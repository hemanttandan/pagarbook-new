require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ limit: '100mb', extended: true }));
app.use(cors());

app.use(express.static(__dirname));
app.use('/face-models', express.static(path.join(__dirname, 'public', 'face-models')));
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir);

const excelFilePath = path.join(uploadsDir, 'Staff_Attendance_Ledger.csv');
if (!fs.existsSync(excelFilePath)) {
  fs.writeFileSync(excelFilePath, 'Type,StaffName,Phone,Date,PunchIn,PunchOut,WorkHours,Status\n');
}

const FACE_MATCH_THRESHOLD = Number(process.env.FACE_MATCH_THRESHOLD || 0.6);

mongoose.connect(process.env.MONGO_URI)
  .then(() => console.log('MongoDB Connected Successfully!'))
  .catch((err) => console.log('Connection Error:', err));

const settingsSchema = new mongoose.Schema({
  key: { type: String, unique: true },
  value: { type: String }
});
const Settings = mongoose.model('Settings', settingsSchema);

const locationSchema = new mongoose.Schema({
  name: { type: String, required: true },
  lat: { type: Number, required: true },
  lng: { type: Number, required: true },
  radiusMeters: { type: Number, default: 500 }
});
const Location = mongoose.model('Location', locationSchema);

const staffSchema = new mongoose.Schema({
  name: { type: String, required: true },
  phone: { type: String, required: true, unique: true },
  salaryAmount: { type: Number, required: true },
  pin: { type: String, required: true, unique: true },
  photo: { type: String },
  documentFile: { type: String },
  faceDescriptor: { type: [Number], default: [] },
  status: { type: String, enum: ['active', 'inactive'], default: 'active' },
  joiningDate: { type: Date, default: Date.now }
});
const Staff = mongoose.model('Staff', staffSchema);

const attendanceSchema = new mongoose.Schema({
  staffId: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff', required: true },
  date: { type: String, required: true },
  punchIn: { type: String },
  punchOut: { type: String },
  punchInPhoto: { type: String },
  punchOutPhoto: { type: String },
  workHours: { type: Number, default: 0 },
  status: { type: String, enum: ['present', 'absent', 'half_day'], default: 'absent' }
});
const Attendance = mongoose.model('Attendance', attendanceSchema);

async function initAdminPassword() {
  const adminSetting = await Settings.findOne({ key: 'adminPassword' });
  if (!adminSetting) {
    await Settings.create({ key: 'adminPassword', value: '1234' });
  }
}
initAdminPassword();

function parseCoordinates(inputStr) {
  if (!inputStr) return null;
  const directMatch = String(inputStr).trim().match(/(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/);
  if (directMatch) {
    return { lat: parseFloat(directMatch[1]), lng: parseFloat(directMatch[2]) };
  }
  return null;
}

function getDistanceFromLatLonInMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * (Math.PI / 180);
  const dLon = (lon2 - lon1) * (Math.PI / 180);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * (Math.PI / 180)) * Math.cos(lat2 * (Math.PI / 180)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

async function isWithinAllowedLocations(userLat, userLng) {
  const locations = await Location.find();
  if (!locations.length) return true;
  return locations.some((loc) => {
    const distMeters = getDistanceFromLatLonInMeters(userLat, userLng, loc.lat, loc.lng);
    return distMeters <= (loc.radiusMeters || 500);
  });
}

function appendToExcelLedger(rowText) {
  fs.appendFileSync(excelFilePath, rowText + '\n');
}

function getIndianCurrentTime() {
  return new Date().toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true
  });
}

function calculateHours(time1, time2) {
  if (!time1 || !time2) return 0;
  try {
    const parseTime = (tStr) => {
      const [time, modifier] = tStr.split(' ');
      let [hours, minutes] = time.split(':').map(Number);
      if ((modifier === 'pm' || modifier === 'PM') && hours < 12) hours += 12;
      if ((modifier === 'am' || modifier === 'AM') && hours === 12) hours = 0;
      return new Date(2000, 0, 1, hours, minutes);
    };
    const diffMs = parseTime(time2) - parseTime(time1);
    return Math.max(0, Math.round((diffMs / (1000 * 60 * 60)) * 10) / 10);
  } catch {
    return 8;
  }
}

function sanitizeFaceDescriptor(descriptor) {
  if (!Array.isArray(descriptor) || descriptor.length !== 128) return [];
  const nums = descriptor.map(Number);
  return nums.every((n) => Number.isFinite(n)) ? nums : [];
}

function euclideanDistance(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 128 || b.length !== 128) return null;
  let sum = 0;
  for (let i = 0; i < 128; i++) {
    const diff = Number(a[i]) - Number(b[i]);
    if (!Number.isFinite(diff)) return null;
    sum += diff * diff;
  }
  return Math.sqrt(sum);
}

app.post('/api/admin/verify', async (req, res) => {
  try {
    const adminSetting = await Settings.findOne({ key: 'adminPassword' });
    const currentPwd = adminSetting ? adminSetting.value : '1234';
    if (req.body.password === currentPwd) return res.json({ success: true });
    return res.status(401).json({ success: false, error: 'Incorrect Password' });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

app.put('/api/admin/update-password', async (req, res) => {
  try {
    await Settings.findOneAndUpdate({ key: 'adminPassword' }, { value: req.body.newPassword }, { upsert: true });
    return res.json({ success: true });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

app.get('/api/locations', async (req, res) => {
  try {
    const locs = await Location.find();
    return res.json({ success: true, data: locs });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/locations', async (req, res) => {
  try {
    const coords = parseCoordinates(req.body.urlOrCoords);
    if (!coords) return res.status(400).json({ success: false, error: 'Invalid Coordinates!' });
    const loc = new Location({
      name: req.body.name,
      lat: coords.lat,
      lng: coords.lng,
      radiusMeters: Number(req.body.radiusMeters) || 500
    });
    await loc.save();
    return res.status(201).json({ success: true, data: loc });
  } catch (e) {
    return res.status(400).json({ success: false, error: e.message });
  }
});

app.delete('/api/locations/:id', async (req, res) => {
  try {
    await Location.findByIdAndDelete(req.params.id);
    return res.json({ success: true });
  } catch (e) {
    return res.status(400).json({ success: false, error: e.message });
  }
});

app.post('/api/staff', async (req, res) => {
  try {
    const { name, phone, salaryAmount, pin, photo, documentFile, faceDescriptor } = req.body;
    const staff = new Staff({
      name,
      phone,
      salaryAmount,
      pin,
      photo,
      documentFile,
      faceDescriptor: sanitizeFaceDescriptor(faceDescriptor),
      status: 'active'
    });
    await staff.save();
    return res.status(201).json({ success: true, data: staff });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

app.get('/api/staff', async (req, res) => {
  try {
    const staffList = await Staff.find();
    return res.json({ success: true, data: staffList });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.put('/api/staff/:id', async (req, res) => {
  try {
    const { name, phone, salaryAmount, pin, photo, documentFile, faceDescriptor } = req.body;
    const updateObj = { name, phone, salaryAmount, pin };
    if (photo) updateObj.photo = photo;
    if (documentFile) updateObj.documentFile = documentFile;
    if (Array.isArray(faceDescriptor) && faceDescriptor.length === 128) {
      updateObj.faceDescriptor = sanitizeFaceDescriptor(faceDescriptor);
    }
    const staff = await Staff.findByIdAndUpdate(req.params.id, updateObj, { new: true });
    return res.json({ success: true, data: staff });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

app.put('/api/staff/:id/status', async (req, res) => {
  try {
    const staff = await Staff.findByIdAndUpdate(req.params.id, { status: req.body.status }, { new: true });
    return res.json({ success: true, data: staff });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

app.delete('/api/staff/:id', async (req, res) => {
  try {
    await Staff.findByIdAndDelete(req.params.id);
    await Attendance.deleteMany({ staffId: req.params.id });
    return res.json({ success: true });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

app.post('/api/verify-pin', async (req, res) => {
  try {
    const matchedStaff = await Staff.findOne({ pin: req.body.pin, status: 'active' });
    if (!matchedStaff) return res.status(404).json({ success: false, error: 'Incorrect PIN or Inactive!' });
    return res.json({ success: true, data: { name: matchedStaff.name, phone: matchedStaff.phone } });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

app.post('/api/submit-photo-geofenced-punch', async (req, res) => {
  const { pin, lat, lng, photo, faceDescriptor } = req.body;
  try {
    const allowed = await isWithinAllowedLocations(Number(lat), Number(lng));
    if (!allowed) return res.status(403).json({ success: false, error: 'Outside allowed location!' });

    const matchedStaff = await Staff.findOne({ pin, status: 'active' });
    if (!matchedStaff) return res.status(404).json({ success: false, error: 'Incorrect PIN or Inactive!' });

    let faceMatchDistance = null;
    const enrolled = sanitizeFaceDescriptor(matchedStaff.faceDescriptor);
    if (enrolled.length === 128) {
      const liveDescriptor = sanitizeFaceDescriptor(faceDescriptor);
      if (liveDescriptor.length !== 128) {
        return res.status(400).json({ success: false, error: 'Live face descriptor missing for verification!' });
      }
      faceMatchDistance = euclideanDistance(enrolled, liveDescriptor);
      if (faceMatchDistance === null || faceMatchDistance > FACE_MATCH_THRESHOLD) {
        return res.status(401).json({
          success: false,
          error: 'Face match failed! Please align face with camera.',
          distance: faceMatchDistance
        });
      }
    }

    const today = new Date().toISOString().split('T')[0];
    const timeNow = getIndianCurrentTime();
    let record = await Attendance.findOne({ staffId: matchedStaff._id, date: today });
    let punchType = 'IN';

    if (!record) {
      record = new Attendance({ staffId: matchedStaff._id, date: today, punchIn: timeNow, punchInPhoto: photo, status: 'absent' });
      await record.save();
      appendToExcelLedger(`IN,${matchedStaff.name},${matchedStaff.phone},${today},${timeNow},N/A,0,ABSENT`);
    } else if (!record.punchOut) {
      punchType = 'OUT';
      record.punchOut = timeNow;
      record.punchOutPhoto = photo;
      record.workHours = calculateHours(record.punchIn, timeNow);
      if (record.workHours >= 8) record.status = 'present';
      else if (record.workHours >= 4) record.status = 'half_day';
      else record.status = 'absent';
      await record.save();
      appendToExcelLedger(`OUT,${matchedStaff.name},${matchedStaff.phone},${today},${record.punchIn},${timeNow},${record.workHours},${record.status}`);
    } else {
      return res.status(400).json({ success: false, error: `Today's IN & OUT completed for ${matchedStaff.name}!` });
    }

    return res.json({
      success: true,
      data: {
        staffName: matchedStaff.name,
        type: punchType,
        time: timeNow,
        workHours: record.workHours,
        faceMatchDistance: faceMatchDistance !== null ? Number(faceMatchDistance.toFixed(3)) : null
      }
    });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

app.delete('/api/attendance/:id', async (req, res) => {
  try {
    await Attendance.findByIdAndDelete(req.params.id);
    return res.json({ success: true });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

app.post('/api/attendance/manual', async (req, res) => {
  const { staffId, date, status } = req.body;
  try {
    const hours = status === 'present' ? 8 : (status === 'half_day' ? 4 : 0);
    const attendance = await Attendance.findOneAndUpdate(
      { staffId, date },
      { status, workHours: hours, punchIn: '09:00:00 AM', punchOut: '05:00:00 PM' },
      { upsert: true, new: true }
    );
    return res.json({ success: true, data: attendance });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

app.post('/api/attendance/edit-time', async (req, res) => {
  const { id, punchIn, punchOut } = req.body;
  try {
    const record = await Attendance.findById(id);
    if (!record) return res.status(404).json({ success: false, error: 'Record not found' });
    record.punchIn = punchIn;
    record.punchOut = punchOut;
    if (punchIn && punchOut) {
      record.workHours = calculateHours(punchIn, punchOut);
      if (record.workHours >= 8) record.status = 'present';
      else if (record.workHours >= 4) record.status = 'half_day';
      else record.status = 'absent';
    }
    await record.save();
    return res.json({ success: true, data: record });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

app.get('/api/attendance/today', async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    const logs = await Attendance.find({ date: today }).populate('staffId');
    return res.json({ success: true, data: logs });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/attendance/all', async (req, res) => {
  const { month, year } = req.query;
  try {
    const query = {};
    let dateRegexStr = '';
    dateRegexStr += (year && year !== 'ALL') ? year : '.*';
    dateRegexStr += (month && month !== 'ALL') ? `-${month.padStart(2, '0')}-` : '-.*-';
    if (month !== 'ALL' || year !== 'ALL') query.date = { $regex: dateRegexStr };
    const logs = await Attendance.find(query).populate('staffId').sort({ date: -1 });
    return res.json({ success: true, data: logs });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/salary/monthly-report', async (req, res) => {
  const { month, year } = req.query;
  try {
    const staffList = await Staff.find({ status: 'active' });
    const startDate = `${year}-${month.padStart(2, '0')}-01`;
    const endDate = `${year}-${month.padStart(2, '0')}-31`;
    const report = [];

    for (const staff of staffList) {
      const logs = await Attendance.find({ staffId: staff._id, date: { $gte: startDate, $lte: endDate } });
      let shiftCompletedDays = 0;
      let halfDays = 0;
      logs.forEach((log) => {
        if (log.workHours >= 8 || log.status === 'present') shiftCompletedDays += 1;
        else if (log.workHours >= 4 || log.status === 'half_day') halfDays += 1;
      });
      const totalEffectiveDays = shiftCompletedDays + (halfDays * 0.5);
      const netPayableSalary = Math.round(totalEffectiveDays * (staff.salaryAmount / 30));
      report.push({
        staffName: staff.name,
        monthlyBaseSalary: staff.salaryAmount,
        shiftCompletedDays,
        halfDays,
        totalEffectiveDays,
        netPayableSalary
      });
    }
    return res.json({ success: true, data: report });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/export/csv', (req, res) => {
  res.download(excelFilePath, 'Staff_Attendance_Ledger.csv');
});

app.get('/api/export/salary-csv', async (req, res) => {
  const { month, year } = req.query;
  try {
    const staffList = await Staff.find({ status: 'active' });
    const startDate = `${year}-${month.padStart(2, '0')}-01`;
    const endDate = `${year}-${month.padStart(2, '0')}-31`;
    let csvContent = 'StaffName,BaseMonthlySalary,PresentDays,HalfDays,EffectiveDays,NetEarnedSalary\n';

    for (const staff of staffList) {
      const logs = await Attendance.find({ staffId: staff._id, date: { $gte: startDate, $lte: endDate } });
      let shiftCompletedDays = 0;
      let halfDays = 0;
      logs.forEach((log) => {
        if (log.workHours >= 8 || log.status === 'present') shiftCompletedDays += 1;
        else if (log.workHours >= 4 || log.status === 'half_day') halfDays += 1;
      });
      const totalEffectiveDays = shiftCompletedDays + (halfDays * 0.5);
      const netPayableSalary = Math.round(totalEffectiveDays * (staff.salaryAmount / 30));
      csvContent += `${staff.name},${staff.salaryAmount},${shiftCompletedDays},${halfDays},${totalEffectiveDays},${netPayableSalary}\n`;
    }

    const salPath = path.join(uploadsDir, `Salary_Report_${month}_${year}.csv`);
    fs.writeFileSync(salPath, csvContent);
    return res.download(salPath);
  } catch {
    return res.status(500).send('Error exporting salary sheet CSV');
  }
});

app.get(/.*/, (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));