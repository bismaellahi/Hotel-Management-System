const express = require('express');
const { createClient } = require('@libsql/client');
const crypto = require('crypto');
const path = require('path');

try { process.loadEnvFile(path.join(__dirname, '.env')); } catch (e) {}

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const client = createClient({
  url: process.env.TURSO_DATABASE_URL || 'file:' + path.join(__dirname, 'hotel.db'),
  authToken: process.env.TURSO_AUTH_TOKEN
});
const run = (sql, args) => client.execute({ sql, args: args.map(a => a === undefined ? null : a) });
const db = {
  exec: sql => client.executeMultiple(sql),
  prepare: sql => ({
    get: async (...a) => (await run(sql, a)).rows[0],
    all: async (...a) => (await run(sql, a)).rows,
    run: (...a) => run(sql, a)
  })
};

['get', 'post', 'put', 'delete'].forEach(m => {
  const original = app[m].bind(app);
  app[m] = (route, ...handlers) => handlers.length
    ? original(route, ...handlers.map(f => (req, res, next) => Promise.resolve(f(req, res, next)).catch(next)))
    : original(route);
});

async function init() {
await db.exec(`
  CREATE TABLE IF NOT EXISTS rooms (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_number TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL,
    price REAL NOT NULL,
    capacity INTEGER NOT NULL DEFAULT 2
  );
  CREATE TABLE IF NOT EXISTS bookings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id INTEGER NOT NULL,
    guest_name TEXT NOT NULL,
    phone TEXT NOT NULL,
    check_in TEXT NOT NULL,
    check_out TEXT NOT NULL,
    services TEXT NOT NULL DEFAULT '',
    services_total REAL NOT NULL DEFAULT 0,
    total REAL NOT NULL,
    status TEXT NOT NULL DEFAULT 'confirmed',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id INTEGER NOT NULL,
    booking_id INTEGER NOT NULL UNIQUE,
    guest_name TEXT NOT NULL,
    rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
    comment TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
    FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE CASCADE
  );
`);

try { await db.exec("ALTER TABLE bookings ADD COLUMN services TEXT NOT NULL DEFAULT ''"); } catch (e) {}
try { await db.exec("ALTER TABLE bookings ADD COLUMN services_total REAL NOT NULL DEFAULT 0"); } catch (e) {}
try { await db.exec("ALTER TABLE bookings ADD COLUMN stage TEXT NOT NULL DEFAULT 'booked'"); } catch (e) {}

try { await db.exec("ALTER TABLE bookings ADD COLUMN payment TEXT NOT NULL DEFAULT 'unpaid'"); } catch (e) {}
try { await db.exec("ALTER TABLE rooms ADD COLUMN image_url TEXT NOT NULL DEFAULT ''"); } catch (e) {}
try { await db.exec("ALTER TABLE rooms ADD COLUMN housekeeping TEXT NOT NULL DEFAULT 'ready'"); } catch (e) {}

if ((await db.prepare('SELECT COUNT(*) AS c FROM rooms').get()).c === 0) {
  const ins = db.prepare('INSERT OR IGNORE INTO rooms (room_number, type, price, capacity) VALUES (?,?,?,?)');
  for (const r of [
    ['101', 'Single', 5000, 1],
    ['102', 'Single', 5000, 1],
    ['201', 'Double', 8000, 2],
    ['202', 'Double', 8500, 2],
    ['301', 'Deluxe', 12000, 3],
    ['401', 'Suite', 20000, 4]
  ]) await ins.run(...r);
}
}

let ready;
app.use(async (req, res, next) => {
  try {
    if (!ready) ready = init().catch(e => { ready = null; throw e; });
    await ready;
    next();
  } catch (e) { next(e); }
});

const SERVICES = [
  { id: 'breakfast', name: 'Breakfast', price: 800 },
  { id: 'laundry', name: 'Laundry', price: 500 },
  { id: 'pickup', name: 'Airport Pickup', price: 2500 },
  { id: 'extrabed', name: 'Extra Bed', price: 1500 }
];

const ADMIN = { username: process.env.ADMIN_USER, password: process.env.ADMIN_PASS };
const SECRET = process.env.TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
const sign = exp => crypto.createHmac('sha256', SECRET).update(String(exp)).digest('hex');
function makeToken() {
  const exp = Date.now() + 12 * 3600 * 1000;
  return exp + '.' + sign(exp);
}
function validToken(t) {
  if (typeof t !== 'string') return false;
  const [exp, sig] = t.split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const good = sign(exp);
  return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
}

function adminOnly(req, res, next) {
  if (validToken(req.headers['x-token'])) return next();
  res.status(401).json({ error: 'Admin login required' });
}

app.post('/api/admin/login', async (req, res) => {
  const { username, password } = req.body;
  if (ADMIN.username && ADMIN.password && username === ADMIN.username && password === ADMIN.password) {
    return res.json({ token: makeToken() });
  }
  res.status(401).json({ error: 'Wrong username or password' });
});

app.get('/api/services', (req, res) => res.json(SERVICES));

const ROOM_SELECT = `
  SELECT r.*,
    (SELECT ROUND(AVG(rating), 1) FROM reviews WHERE room_id = r.id) AS avg_rating,
    (SELECT COUNT(*) FROM reviews WHERE room_id = r.id) AS review_count
  FROM rooms r`;

app.get('/api/rooms', async (req, res) => {
  const { checkin, checkout } = req.query;
  let rows;
  if (checkin && checkout) {
    rows = await db.prepare(`${ROOM_SELECT}
      WHERE r.id NOT IN (
        SELECT room_id FROM bookings
        WHERE status = 'confirmed' AND check_in < ? AND check_out > ?)
      ORDER BY r.room_number`).all(checkout, checkin);
  } else {
    rows = await db.prepare(`${ROOM_SELECT} ORDER BY r.room_number`).all();
  }
  res.json(rows);
});

app.post('/api/rooms', adminOnly, async (req, res) => {
  const { room_number, type, price, capacity } = req.body;
  if (!room_number || !type || !price || !capacity)
    return res.status(400).json({ error: 'All fields required' });
  const priceNum = Number(price), capNum = Number(capacity);
  if (!Number.isFinite(priceNum) || priceNum <= 0)
    return res.status(400).json({ error: 'Price must be a number greater than 0' });
  if (!Number.isInteger(capNum) || capNum < 1)
    return res.status(400).json({ error: 'Capacity must be a whole number of 1 or more' });
  try {
    await db.prepare('INSERT INTO rooms (room_number, type, price, capacity) VALUES (?,?,?,?)')
      .run(String(room_number).trim(), String(type).trim(), priceNum, capNum);
    res.json({ message: 'Room added' });
  } catch (e) {
    if (String(e.message).includes('UNIQUE'))
      return res.status(400).json({ error: 'Room number already exists' });
    throw e;
  }
});

app.delete('/api/rooms/:id', adminOnly, async (req, res) => {
  await db.prepare('DELETE FROM reviews WHERE room_id = ?').run(req.params.id);
  await db.prepare('DELETE FROM bookings WHERE room_id = ?').run(req.params.id);
  await db.prepare('DELETE FROM rooms WHERE id = ?').run(req.params.id);
  res.json({ message: 'Room deleted' });
});

function fmt(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function pricing(room, checkIn, checkOut) {
  const start = new Date(checkIn + 'T00:00:00'), end = new Date(checkOut + 'T00:00:00');
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const ahead = Math.round((start - today) / 86400000);
  const rows = []; let total = 0;
  for (let d = new Date(start); d < end; d.setDate(d.getDate() + 1)) {
    let m = 1; const why = [];
    const dow = d.getDay(), mo = d.getMonth();
    if (dow === 5 || dow === 6) { m += 0.2; why.push('Weekend +20%'); }
    if (mo === 11 || mo === 0 || mo === 5) { m += 0.25; why.push('Peak season +25%'); }
    if (ahead >= 30) { m -= 0.1; why.push('Early bird -10%'); }
    else if (ahead <= 2) { m += 0.15; why.push('Last minute +15%'); }
    const price = Math.round(room.price * m);
    total += price;
    rows.push({ date: fmt(d), price, note: why.join(', ') || 'Standard rate' });
  }
  return { rows, total };
}

app.get('/api/quote', async (req, res) => {
  const { room_id, checkin, checkout } = req.query;
  const room = await db.prepare('SELECT * FROM rooms WHERE id = ?').get(room_id);
  if (!room || !checkin || !checkout || !(new Date(checkout) > new Date(checkin)))
    return res.status(400).json({ error: 'Valid room and dates required' });
  res.json(pricing(room, checkin, checkout));
});

app.get('/api/calendar', async (req, res) => {
  const room = await db.prepare('SELECT * FROM rooms WHERE id = ?').get(req.query.room_id);
  if (!room) return res.status(404).json({ error: 'Room not found' });
  const out = [];
  const d = new Date(); d.setHours(0, 0, 0, 0);
  const taken = await db.prepare(`SELECT check_in, check_out FROM bookings WHERE room_id = ? AND status = 'confirmed'`).all(room.id);
  for (let i = 0; i < 30; i++) {
    const next = new Date(d); next.setDate(next.getDate() + 1);
    const from = fmt(d), to = fmt(next);
    const booked = taken.some(b => b.check_in < to && b.check_out > from);
    out.push({ date: from, price: pricing(room, from, to).total, booked });
    d.setDate(d.getDate() + 1);
  }
  res.json(out);
});

const todayPK = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Karachi' });
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);

app.post('/api/bookings', async (req, res) => {
  const { room_id, guest_name, phone, check_in, check_out, services } = req.body;
  if (!room_id || !guest_name || !phone || !check_in || !check_out)
    return res.status(400).json({ error: 'All fields required' });

  if (!isDate(check_in) || !isDate(check_out))
    return res.status(400).json({ error: 'Invalid date' });
  if (check_in < todayPK())
    return res.status(400).json({ error: 'Check-in date cannot be in the past' });

  const nights = Math.round((new Date(check_out) - new Date(check_in)) / 86400000);
  if (isNaN(nights) || nights < 1)
    return res.status(400).json({ error: 'Check-out must be after check-in' });

  const room = await db.prepare('SELECT * FROM rooms WHERE id = ?').get(room_id);
  if (!room) return res.status(404).json({ error: 'Room not found' });

  const clash = await db.prepare(`
    SELECT id FROM bookings WHERE room_id = ? AND status = 'confirmed'
    AND check_in < ? AND check_out > ?`).get(room_id, check_out, check_in);
  if (clash)
    return res.status(409).json({ error: 'Room already booked for these dates' });

  const chosen = SERVICES.filter(s => Array.isArray(services) && services.includes(s.id));
  const servicesTotal = chosen.reduce((sum, s) => sum + s.price, 0);
  const total = pricing(room, check_in, check_out).total + servicesTotal;

  const result = await db.prepare(`
    INSERT INTO bookings (room_id, guest_name, phone, check_in, check_out, services, services_total, total)
    VALUES (?,?,?,?,?,?,?,?)`).run(
      room_id, String(guest_name).trim(), String(phone).trim(), check_in, check_out,
      chosen.map(s => s.name).join(', '), servicesTotal, total);

  res.json({
    message: 'Booking confirmed',
    booking_id: Number(result.lastInsertRowid),
    nights, services_total: servicesTotal, total
  });
});

app.get('/api/bookings', adminOnly, async (req, res) => {
  const rows = await db.prepare(`
    SELECT b.*, r.room_number, r.type
    FROM bookings b JOIN rooms r ON r.id = b.room_id
    ORDER BY b.id DESC`).all();
  res.json(rows);
});

app.put('/api/bookings/:id/cancel', adminOnly, async (req, res) => {
  const b = await db.prepare('SELECT * FROM bookings WHERE id = ?').get(req.params.id);
  if (!b) return res.status(404).json({ error: 'Booking not found' });
  if (b.status !== 'confirmed')
    return res.status(400).json({ error: 'Booking is already cancelled' });
  if (b.stage !== 'booked')
    return res.status(400).json({ error: 'A guest who has checked in or out cannot be cancelled' });
  await db.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").run(b.id);
  res.json({ message: 'Booking cancelled' });
});

app.get('/api/bookings/:id', adminOnly, async (req, res) => {
  const row = await db.prepare(`
    SELECT b.*, r.room_number, r.type
    FROM bookings b JOIN rooms r ON r.id = b.room_id
    WHERE b.id = ?`).get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Booking not found' });
  res.json(row);
});

app.put('/api/bookings/:id/stage', adminOnly, async (req, res) => {
  const b = await db.prepare('SELECT * FROM bookings WHERE id = ?').get(req.params.id);
  if (!b) return res.status(404).json({ error: 'Booking not found' });
  const next = { booked: 'checked_in', checked_in: 'checked_out' }[b.stage];
  if (b.status !== 'confirmed' || !next)
    return res.status(400).json({ error: 'This booking cannot move to the next stage' });
  if (next === 'checked_in') {
    const room = await db.prepare('SELECT housekeeping FROM rooms WHERE id = ?').get(b.room_id);
    if (room.housekeeping === 'cleaning')
      return res.status(400).json({ error: 'Room is still being cleaned. Mark it ready in the Rooms tab.' });
  }
  await db.prepare('UPDATE bookings SET stage = ? WHERE id = ?').run(next, b.id);
  if (next === 'checked_out')
    await db.prepare("UPDATE rooms SET housekeeping = 'cleaning' WHERE id = ?").run(b.room_id);
  res.json({ message: 'Guest is now ' + next.replace('_', ' '), stage: next });
});

async function findMine({ booking_id, phone }) {
  return await db.prepare(`
    SELECT b.*, r.room_number, r.type, r.capacity
    FROM bookings b JOIN rooms r ON r.id = b.room_id
    WHERE b.id = ? AND b.phone = ?`).get(Number(booking_id) || 0, String(phone || '').trim());
}

app.post('/api/my-booking', async (req, res) => {
  const b = await findMine(req.body);
  if (!b) return res.status(404).json({ error: 'No booking matches this ID and phone number' });
  res.json(b);
});

app.post('/api/my-booking/cancel', async (req, res) => {
  const b = await findMine(req.body);
  if (!b) return res.status(404).json({ error: 'No booking matches this ID and phone number' });
  if (b.status !== 'confirmed' || b.stage !== 'booked')
    return res.status(400).json({ error: 'This booking can no longer be cancelled' });
  await db.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").run(b.id);
  res.json({ message: 'Booking cancelled' });
});

app.put('/api/bookings/:id/payment', adminOnly, async (req, res) => {
  const { payment } = req.body;
  if (!['unpaid', 'advance', 'paid'].includes(payment))
    return res.status(400).json({ error: 'Invalid payment status' });
  await db.prepare('UPDATE bookings SET payment = ? WHERE id = ?').run(payment, req.params.id);
  res.json({ message: 'Payment updated' });
});

app.put('/api/rooms/:id', adminOnly, async (req, res) => {
  const price = Number(req.body.price);
  if (req.body.price !== undefined) {
    if (!(price > 0)) return res.status(400).json({ error: 'Price must be more than 0' });
    await db.prepare('UPDATE rooms SET price = ? WHERE id = ?').run(price, req.params.id);
  }
  if (req.body.image_url !== undefined) {
    const img = String(req.body.image_url);
    if (img !== '' && !(img.startsWith('data:image/jpeg;base64,') && img.length < 400000))
      return res.status(400).json({ error: 'Photo must be a JPEG under 300 KB' });
    await db.prepare('UPDATE rooms SET image_url = ? WHERE id = ?').run(img, req.params.id);
  }
  if (req.body.housekeeping === 'ready')
    await db.prepare("UPDATE rooms SET housekeeping = 'ready' WHERE id = ?").run(req.params.id);
  res.json({ message: 'Room updated' });
});

app.get('/api/reviews', async (req, res) => {
  const base = `
    SELECT rv.id, rv.guest_name, rv.rating, rv.comment, rv.created_at, r.room_number
    FROM reviews rv JOIN rooms r ON r.id = rv.room_id`;
  const rows = req.query.room_id
    ? await db.prepare(`${base} WHERE rv.room_id = ? ORDER BY rv.id DESC`).all(req.query.room_id)
    : await db.prepare(`${base} ORDER BY rv.id DESC`).all();
  res.json(rows);
});

app.post('/api/reviews', async (req, res) => {
  const { room_id, booking_id, phone, rating, comment } = req.body;
  const stars = Number(rating);
  if (!room_id || !booking_id || !phone || !comment || !String(comment).trim())
    return res.status(400).json({ error: 'All fields required' });
  if (!Number.isInteger(stars) || stars < 1 || stars > 5)
    return res.status(400).json({ error: 'Rating must be between 1 and 5' });

  const booking = await db.prepare(`
    SELECT * FROM bookings
    WHERE id = ? AND room_id = ? AND phone = ? AND status = 'confirmed' AND stage = 'checked_out'`)
    .get(booking_id, room_id, String(phone).trim());
  if (!booking)
    return res.status(400).json({ error: 'Booking ID and phone number do not match a checked-out stay in this room' });

  const already = await db.prepare('SELECT id FROM reviews WHERE booking_id = ?').get(booking_id);
  if (already)
    return res.status(409).json({ error: 'A review has already been submitted for this booking' });

  await db.prepare(`INSERT INTO reviews (room_id, booking_id, guest_name, rating, comment)
              VALUES (?,?,?,?,?)`)
    .run(room_id, booking_id, booking.guest_name, stars, String(comment).trim().slice(0, 500));
  res.json({ message: 'Review submitted. Thank you!' });
});

app.delete('/api/reviews/:id', adminOnly, async (req, res) => {
  await db.prepare('DELETE FROM reviews WHERE id = ?').run(req.params.id);
  res.json({ message: 'Review deleted' });
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Server error' });
});

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log('Hotel app running: http://localhost:' + PORT));
}
module.exports = app;