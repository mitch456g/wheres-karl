var express = require('express');
var Database = require('better-sqlite3');
var cors = require('cors');
var path = require('path');
var fs = require('fs');

var HISTORY_FILE = path.join(__dirname, 'report-history.jsonl');

function logToHistory(entry) {
  fs.appendFile(HISTORY_FILE, JSON.stringify(entry) + '\n', function(err) {
    if (err) console.warn('Failed to write history:', err);
  });
}

var app = express();
var db = new Database(path.join(__dirname, 'reports.db'));

// Create table
db.exec(
  'CREATE TABLE IF NOT EXISTS reports (' +
  '  id INTEGER PRIMARY KEY AUTOINCREMENT,' +
  '  lat REAL NOT NULL,' +
  '  lng REAL NOT NULL,' +
  '  intensity REAL NOT NULL,' +
  '  level INTEGER NOT NULL,' +
  '  neighborhood TEXT NOT NULL,' +
  '  user TEXT NOT NULL,' +
  '  device_id TEXT NOT NULL DEFAULT \'anon\',' +
  '  created_at INTEGER NOT NULL' +
  ')'
);

// Add device_id column if missing (migration for existing DBs)
try {
  db.exec('ALTER TABLE reports ADD COLUMN device_id TEXT NOT NULL DEFAULT \'anon\'');
} catch (e) {
  // column already exists
}

// Spotter trust weights — penalties expire over time
db.exec(
  'CREATE TABLE IF NOT EXISTS spotter_weights (' +
  '  device_id TEXT PRIMARY KEY,' +
  '  weight REAL NOT NULL DEFAULT 1.0,' +
  '  penalized_at INTEGER NOT NULL DEFAULT 0' +
  ')'
);

var PENALTY_DURATION_MS = 3 * 3600000; // penalties last 3 hours
var PENALTY_WEIGHT = 0.2; // penalized spotters count at 20%
var OUTLIER_THRESHOLD = 0.4; // intensity difference to be considered an outlier
var MIN_REPORTS_FOR_CONSENSUS = 2; // need at least 2 other reports to judge

function getSpotterWeight(deviceId) {
  var row = db.prepare('SELECT * FROM spotter_weights WHERE device_id = ?').get(deviceId);
  if (!row) return 1.0;
  var age = Date.now() - row.penalized_at;
  if (age >= PENALTY_DURATION_MS) {
    // Penalty expired, restore full weight
    db.prepare('DELETE FROM spotter_weights WHERE device_id = ?').run(deviceId);
    return 1.0;
  }
  // Gradually restore weight as penalty ages
  var progress = age / PENALTY_DURATION_MS;
  return row.weight + (1.0 - row.weight) * progress;
}

var MAX_REPORTS_PER_HOUR = 3;

function applyPenalty(deviceId, weight) {
  var w = weight != null ? weight : PENALTY_WEIGHT;
  db.prepare(
    'INSERT INTO spotter_weights (device_id, weight, penalized_at) VALUES (?, ?, ?) ' +
    'ON CONFLICT(device_id) DO UPDATE SET weight = ?, penalized_at = ?'
  ).run(deviceId, w, Date.now(), w, Date.now());
}

function checkAndPenalize(deviceId, neighborhood, intensity) {
  var cutoff = Date.now() - 3600000;

  // Penalize for submitting too many reports in an hour, scaling with excess
  var reportCount = db.prepare(
    'SELECT COUNT(*) AS cnt FROM reports WHERE device_id = ? AND created_at >= ?'
  ).get(deviceId, cutoff);
  var excess = reportCount.cnt - MAX_REPORTS_PER_HOUR;
  if (excess > 0) {
    // Weight drops further with each extra report: 0.2, 0.1, 0.05, 0.025, ...
    var spamWeight = Math.max(0.01, PENALTY_WEIGHT / Math.pow(2, excess - 1));
    applyPenalty(deviceId, spamWeight);
    return;
  }

  // Penalize for outlier reports vs neighborhood consensus
  var others = db.prepare(
    'SELECT intensity FROM reports WHERE neighborhood = ? AND device_id != ? AND created_at >= ?'
  ).all(neighborhood, deviceId, cutoff);

  if (others.length < MIN_REPORTS_FOR_CONSENSUS) return;

  var sum = 0;
  for (var i = 0; i < others.length; i++) sum += others[i].intensity;
  var consensus = sum / others.length;

  if (Math.abs(intensity - consensus) > OUTLIER_THRESHOLD) {
    applyPenalty(deviceId);
  }
}

app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

// GET /api/reports - returns non-stale reports (last 3 hours) with spotter weights
app.get('/api/reports', function(req, res) {
  var cutoff = Date.now() - 10800000;
  var rows = db.prepare('SELECT * FROM reports WHERE created_at >= ? ORDER BY created_at DESC').all(cutoff);
  var result = rows.map(function(r) {
    r.weight = getSpotterWeight(r.device_id);
    return r;
  });
  res.json(result);
});

// GET /api/reports/last - returns the latest report for a given device
app.get('/api/reports/last', function(req, res) {
  var deviceId = req.query.device_id;
  if (!deviceId) {
    return res.status(400).json({ error: 'Missing device_id' });
  }
  var row = db.prepare('SELECT * FROM reports WHERE device_id = ? ORDER BY created_at DESC LIMIT 1').get(deviceId);
  res.json(row || null);
});

// POST /api/reports - submit a new report
app.post('/api/reports', function(req, res) {
  var b = req.body;
  if (b.lat == null || b.lng == null || b.intensity == null || b.level == null || !b.neighborhood) {
    return res.status(400).json({ error: 'Missing fields' });
  }
  var deviceId = b.device_id || 'anon';
  var stmt = db.prepare('INSERT INTO reports (lat, lng, intensity, level, neighborhood, user, device_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  var info = stmt.run(b.lat, b.lng, b.intensity, b.level, b.neighborhood, b.user || 'anon', deviceId, Date.now());
  logToHistory({
    action: 'create', id: Number(info.lastInsertRowid), lat: b.lat, lng: b.lng,
    intensity: b.intensity, level: b.level, neighborhood: b.neighborhood,
    user: b.user || 'anon', device_id: deviceId, timestamp: Date.now()
  });
  // Check if this report is an outlier and penalize if so
  checkAndPenalize(deviceId, b.neighborhood, b.intensity);
  res.json({ id: info.lastInsertRowid });
});

// DELETE /api/reports/:id - delete your own non-stale report
app.delete('/api/reports/:id', function(req, res) {
  var id = parseInt(req.params.id);
  var deviceId = req.query.device_id;
  if (!deviceId) {
    return res.status(400).json({ error: 'Missing device_id' });
  }
  var row = db.prepare('SELECT * FROM reports WHERE id = ?').get(id);
  if (!row) {
    return res.status(404).json({ error: 'Report not found' });
  }
  if (row.device_id !== deviceId) {
    return res.status(403).json({ error: 'Not your report' });
  }
  var age = Date.now() - row.created_at;
  if (age >= 10800000) {
    return res.status(410).json({ error: 'Report is stale and already expired' });
  }
  db.prepare('DELETE FROM reports WHERE id = ?').run(id);
  logToHistory({
    action: 'delete', id: id, neighborhood: row.neighborhood,
    device_id: deviceId, timestamp: Date.now()
  });
  res.json({ deleted: true });
});

var PORT = 3000;
app.listen(PORT, '0.0.0.0', function() {
  console.log('Where\'s Karl server running on http://0.0.0.0:' + PORT);
});
