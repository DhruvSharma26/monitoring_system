const mongoose = require("mongoose");
const Device = require("../models/Device");
const LatestDeviceStatus = require("../models/LatestDeviceStatus");
const SensorData = require("../models/SensorData");
const Task = require("../models/Task");
const User = require("../models/User");
const Alert = require("../models/Alert");
const Settings = require("../models/Settings");
const ratingService = require("../services/ratingService");
const { classifyTelemetry } = require("../services/alertClassifier");

const getToiletDetails = async (req, res) => {
    try {
        const { deviceId } = req.params;

        const isObjectId = mongoose.Types.ObjectId.isValid(deviceId);
        const device = await Device.findOne({
            $or: isObjectId
                ? [{ _id: deviceId }, { deviceId }, { device_uid: deviceId }]
                : [{ deviceId }, { device_uid: deviceId }]
        }).populate("assignedStaff", "name empId userId email mobile_number designation");

        if (!device) {
            return res.status(404).json({ success: false, message: "Device not found" });
        }

        const devUids = [
            device.device_uid,
            device.deviceId,
            device._id ? device._id.toString() : null
        ].filter(Boolean);

        const regexUids = devUids.map(u => new RegExp(`^${u}$`, "i"));

        const tenDaysAgo = new Date();
        tenDaysAgo.setDate(tenDaysAgo.getDate() - 10);

        // Fetch all relevant data concurrently
        const [
            allDeviceStatuses,
            sensorLogs,
            alertDocs,
            allCompletedTasks,
            assignedUser,
            settings
        ] = await Promise.all([
            LatestDeviceStatus.find().lean(),
            SensorData.find({
                $or: [
                    { device_uid: { $in: regexUids } },
                    { deviceId: { $in: regexUids } }
                ]
            }).sort({ timestamp: -1, createdAt: -1 }).lean(),
            Alert.find({
                $or: [
                    { device: device._id },
                    { device_uid: { $in: regexUids } },
                    { deviceId: { $in: regexUids } }
                ]
            }).sort({ createdAt: -1 }).lean(),
            Task.find({
                $or: [
                    { device: device._id },
                    { device_uid: { $in: regexUids } },
                    { deviceId: { $in: regexUids } }
                ],
                status: { $in: ["COMPLETED", "VERIFIED", "RESOLVED", "SUBMITTED"] }
            }).populate("staff", "name empId userId email mobile_number").sort({ completedAt: -1, verifiedAt: -1, updatedAt: -1 }).lean(),
            User.findOne({ assignedDevice: device._id }).lean(),
            Settings.findOne({ adminId: req.user.id }).lean()
        ]);

        const userSettings = settings || (await Settings.findOne().lean()) || { counterThreshold: 100, odorThreshold: 200 };
        const odorThreshold = Number(userSettings?.odorThreshold) || 200;
        const counterThreshold = Number(userSettings?.counterThreshold) || 100;
        const asValidDate = value => {
            if (!value) return null;
            const date = new Date(value);
            return Number.isNaN(date.getTime()) ? null : date;
        };

        // Latest MQTT status
        let latestStatus = {};
        for (const item of allDeviceStatuses) {
            const matchUid = (item.device_uid && devUids.some(u => u.toLowerCase() === item.device_uid.toLowerCase())) ||
                             (item.deviceId && devUids.some(u => u.toLowerCase() === item.deviceId.toLowerCase()));
            if (matchUid) {
                const itemTimestamp = asValidDate(item.timestamp || item.updatedAt || item.createdAt);
                const currentTimestamp = asValidDate(latestStatus.timestamp || latestStatus.updatedAt || latestStatus.createdAt);
                if (!currentTimestamp || (itemTimestamp && itemTimestamp > currentTimestamp)) {
                    latestStatus = item;
                }
            }
        }

        // 1. Status Calculation: Driven by active open/assigned alerts & latest telemetry
        let status = "Clean";
        const openAlertsForDevice = (alertDocs || []).filter(a => a.status === "OPEN" || a.status === "ASSIGNED");
        if (openAlertsForDevice.length > 0) {
            const hasCritical = openAlertsForDevice.some(a => {
                const cat = (a.alertCategory || a.alertType || a.toiletStatus || "").toLowerCase();
                return cat.includes("critical");
            });
            status = hasCritical ? "Critical" : "Need Attention";
        } else {
            // No open or assigned alerts -> Toilet is Clean!
            status = "Clean";
        }

        // 2. Resolve Last Cleaned Task & Staff
        const alertMap = {};
        (alertDocs || []).forEach(a => { alertMap[String(a._id)] = a; });

        const lastCompletedTask = allCompletedTasks.find(t => {
            if (t.device && devUids.some(u => String(t.device).toLowerCase() === u.toLowerCase())) return true;
            if (t.deviceId && devUids.some(u => String(t.deviceId).toLowerCase() === u.toLowerCase())) return true;
            if (t.device_uid && devUids.some(u => String(t.device_uid).toLowerCase() === u.toLowerCase())) return true;
            if (t.alert && alertMap[String(t.alert)]) {
                const al = alertMap[String(t.alert)];
                if (al.device && devUids.some(u => String(al.device).toLowerCase() === u.toLowerCase())) return true;
                if (al.deviceId && devUids.some(u => String(al.deviceId).toLowerCase() === u.toLowerCase())) return true;
                if (al.device_uid && devUids.some(u => String(al.device_uid).toLowerCase() === u.toLowerCase())) return true;
            }
            return false;
        });

        let lastCleanedByStaff = "";
        let lastCleanedDate = null;
        let lastCleanedByStaffName = "";
        let lastCleanedByStaffUserId = "";
        let lastCleanedByStaffEmpId = "";

        if (lastCompletedTask) {
            const cleanedDate = lastCompletedTask.completedAt || lastCompletedTask.verifiedAt || lastCompletedTask.submittedAt || lastCompletedTask.updatedAt;
            if (cleanedDate) {
                lastCleanedDate = new Date(cleanedDate).toISOString();
            }
            const looksLikeDate = value =>
                /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(value.trim()) ||
                /^\d{1,2}\s+[A-Za-z]{3,}\s+\d{4}(?:,|\s|$)/.test(value.trim());
            const latestAttempt = Array.isArray(lastCompletedTask.attempts)
                ? [...lastCompletedTask.attempts].reverse().find(attempt =>
                    typeof attempt.staffName === "string" &&
                    attempt.staffName.trim() &&
                    !looksLikeDate(attempt.staffName))
                : null;
            const cleanerName = [lastCompletedTask.staff?.name, latestAttempt?.staffName]
                .find(name => typeof name === "string" && name.trim() && !looksLikeDate(name)) || "";
            if (cleanerName) {
                lastCleanedByStaffName = cleanerName;
                lastCleanedByStaffUserId = lastCompletedTask.staff?.userId || "";
                lastCleanedByStaffEmpId = lastCompletedTask.staff?.empId || "";
                lastCleanedByStaff = lastCleanedByStaffName;
            }
        }

        const toIstDateKey = timestamp =>
            new Date(timestamp.getTime() + 330 * 60 * 1000).toISOString().slice(0, 10);
        const latestCleaningDate = (allCompletedTasks || []).reduce((latest, task) => {
            const timestamp = [
                task.completedAt,
                task.verifiedAt,
                task.submittedAt,
                task.updatedAt
            ].map(asValidDate).find(Boolean);
            return timestamp && (!latest || timestamp > latest) ? timestamp : latest;
        }, null);
        const lastCleanedIstDate = latestCleaningDate
            ? toIstDateKey(latestCleaningDate)
            : null;
        const dailyCounterMaxima = new Map();
        (sensorLogs || []).forEach(log => {
            const timestamp = asValidDate(log.timestamp || log.createdAt);
            if (!timestamp) return;

            const istDate = toIstDateKey(timestamp);
            if (lastCleanedIstDate && istDate <= lastCleanedIstDate) return;

            const counterValues = [log.Counter, log.CounterValue]
                .map(Number)
                .filter(Number.isFinite);
            if (counterValues.length === 0) return;
            const counter = Math.max(...counterValues);
            dailyCounterMaxima.set(istDate, Math.max(dailyCounterMaxima.get(istDate) || 0, counter));
        });
        const countSinceLastCleaned = [...dailyCounterMaxima.values()]
            .reduce((total, dailyMaximum) => total + dailyMaximum, 0);

        // 3. Build Telemetry Fusion for 7-Day History
        const allTelemetry = [];
        (sensorLogs || []).forEach(s => {
            const dt = new Date(s.timestamp || s.createdAt);
            const istDate = dt.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
            allTelemetry.push({
                source: "sensor",
                istDate,
                timestamp: dt,
                Counter: Number(s.Counter ?? s.CounterValue ?? 0),
                Odor: Number(s.OdorSensVal ?? s.OdorLevel ?? 0),
                feedback: s.feedback
            });
        });

        (alertDocs || []).forEach(a => {
            const dt = new Date(a.createdAt || a.updatedAt);
            const istDate = dt.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
            allTelemetry.push({
                source: "alert",
                istDate,
                timestamp: dt,
                Counter: Number(a.Counter ?? a.counterValue ?? a.CounterValue ?? 0),
                Odor: Number(a.OdorSensVal ?? a.odorValue ?? a.OdorLevel ?? 0),
                feedback: a.feedback
            });
        });

        const now = new Date();
        const counterHistory = [];
        const odorHistory = [];
        const ratingHistory = [];
        const cleaningHistory = [];

        for (let i = 6; i >= 0; i--) {
            const targetDate = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
            const targetDateStr = targetDate.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
            const dayLabel = targetDate.toLocaleDateString("en-US", { weekday: "short", timeZone: "Asia/Kolkata" });

            // Telemetry for this IST day
            const dayTelemetries = allTelemetry.filter(t => t.istDate === targetDateStr);

            // Cleanings for this IST day
            const dayCleanings = (allCompletedTasks || []).filter(t => {
                const cDate = new Date(t.completedAt || t.verifiedAt || t.updatedAt || t.createdAt);
                const cIstDate = cDate.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
                return cIstDate === targetDateStr;
            });

            let dayCounter = 0;
            let dayOdor = 0;
            let dayRating = 5.0;

            if (dayTelemetries.length > 0) {
                // Peak visitor counter
                for (const t of dayTelemetries) {
                    if (t.Counter > dayCounter) dayCounter = t.Counter;
                }

                // Average Odor (prioritize positive readings if present)
                const odorPositives = dayTelemetries.map(t => t.Odor).filter(o => o > 0);
                if (odorPositives.length > 0) {
                    dayOdor = Math.round(odorPositives.reduce((sum, v) => sum + v, 0) / odorPositives.length);
                } else {
                    const sumAll = dayTelemetries.reduce((sum, t) => sum + t.Odor, 0);
                    dayOdor = Math.round(sumAll / dayTelemetries.length);
                }

                // Rating Calculation
                const explicitFbs = dayTelemetries.filter(t => t.feedback !== undefined && t.feedback !== null && Number(t.feedback) > 0);
                if (explicitFbs.length > 0) {
                    const sumStars = explicitFbs.reduce((acc, l) => {
                        const fb = Number(l.feedback);
                        const stars = (fb === 1 || fb === 2) ? 5.0 : (fb === 3 ? 3.0 : 1.0);
                        return acc + stars;
                    }, 0);
                    dayRating = parseFloat((sumStars / explicitFbs.length).toFixed(1));
                } else {
                    dayRating = 5.0;
                }
            } else if (i === 0 && latestStatus) {
                // Fallback for today from live telemetry
                const curC = Number(latestStatus.Counter ?? latestStatus.CounterValue) || 0;
                const curO = Number(latestStatus.OdorSensVal ?? latestStatus.OdorLevel) || 0;
                dayCounter = curC;
                dayOdor = curO;
                const fb = Number(latestStatus.feedback) || 1;
                dayRating = (fb === 1 || fb === 2) ? 5.0 : (fb === 3 ? 3.0 : 1.0);
            } else {
                dayCounter = 0;
                dayOdor = 0;
                dayRating = 0.0;
            }

            counterHistory.push({ day: dayLabel, date: targetDateStr, value: dayCounter });
            odorHistory.push({ day: dayLabel, date: targetDateStr, value: dayOdor });
            ratingHistory.push({ day: dayLabel, date: targetDateStr, value: dayRating });
            cleaningHistory.push({ day: dayLabel, date: targetDateStr, value: dayCleanings.length });
        }

        // 4. Calculate 24-hour average rating using ratingService
        const metrics24h = await ratingService.get24HourMetrics(devUids);
        let averageRating = metrics24h.averageRating !== null ? metrics24h.averageRating : 5.0;

        const latestDateStr = latestStatus && latestStatus.timestamp ? new Date(latestStatus.timestamp).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }) : null;
        const todayDateStr = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
        const isLatestToday = Boolean(latestDateStr && latestDateStr === todayDateStr);

        let totalUsage = isLatestToday ? (Number(latestStatus?.Counter ?? latestStatus?.CounterValue) || 0) : 0;
        const latestSensorLog = sensorLogs[0] || null;
        const latestSensorTimestamp = asValidDate(latestSensorLog?.timestamp || latestSensorLog?.createdAt);
        const lastCommunicationDate = latestSensorTimestamp;

        const isLiveTimestamp = timestamp => Boolean(
            timestamp &&
            timestamp.getTime() <= now.getTime() &&
            timestamp.getTime() >= now.getTime() - 60 * 60 * 1000
        );
        const getLiveReading = fields => {
            const log = sensorLogs.find(sensorLog => {
                const timestamp = asValidDate(sensorLog.timestamp || sensorLog.createdAt);
                const value = fields
                    .map(field => sensorLog[field])
                    .find(fieldValue => fieldValue !== undefined && fieldValue !== null);
                return value !== undefined && value !== null && isLiveTimestamp(timestamp);
            });
            if (!log) return null;

            return {
                value: fields
                    .map(field => log[field])
                    .find(fieldValue => fieldValue !== undefined && fieldValue !== null),
                timestamp: asValidDate(log.timestamp || log.createdAt)
            };
        };
        const currentCounterReading = getLiveReading(["Counter", "CounterValue"]);
        const currentOdorReading = getLiveReading(["OdorSensVal", "OdorLevel"]);
        const currentCounter = currentCounterReading ? (Number(currentCounterReading.value) || 0) : null;
        const currentCounterTimestamp = currentCounterReading ? currentCounterReading.timestamp.toISOString() : null;
        const currentOdor = currentOdorReading ? (Number(currentOdorReading.value) || 0) : null;
        const currentOdorTimestamp = currentOdorReading ? currentOdorReading.timestamp.toISOString() : null;
        let currentFeedback = isLatestToday ? (latestStatus?.feedback || 1) : 1;

        // Filter sensor logs strictly for today's date in IST
        const todaySensorLogs = (sensorLogs || []).filter(l => {
            const lDateStr = l.timestamp ? new Date(l.timestamp).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }) : null;
            return lDateStr && lDateStr === todayDateStr;
        });

        if (todaySensorLogs.length > 0) {
            const maxTodayCounter = Math.max(...todaySensorLogs.map(l => Number(l.Counter ?? l.CounterValue) || 0));
            if (maxTodayCounter > totalUsage) totalUsage = maxTodayCounter;

        }

        const todayOdorReadings = todaySensorLogs.map(l => Number(l.OdorSensVal ?? l.OdorLevel) || 0);
        if (isLatestToday && (latestStatus?.OdorSensVal !== undefined || latestStatus?.OdorLevel !== undefined)) {
            todayOdorReadings.push(Number(latestStatus.OdorSensVal ?? latestStatus.OdorLevel) || 0);
        }
        const todayPeakOdor = todayOdorReadings.length > 0 ? Math.max(...todayOdorReadings) : null;

        const liveSensorObj = {
            Counter: currentCounter,
            CounterValue: currentCounter,
            OdorSensVal: currentOdor,
            OdorLevel: currentOdor,
            feedback: currentFeedback,
            timestamp: lastCommunicationDate ? lastCommunicationDate.toISOString() : null,
            counterTimestamp: currentCounterTimestamp,
            odorTimestamp: currentOdorTimestamp
        };

        const resolvedStaff = device.assignedStaff || assignedUser || null;

        res.status(200).json({
            success: true,
            device,
            status,
            averageRating,
            totalUsage,
            countSinceLastCleaned,
            latestSensor: liveSensorObj,
            currentCounter: currentCounter,
            currentCounterValue: currentCounter,
            currentCounterTimestamp,
            currentOdor: currentOdor,
            currentOdorLevel: currentOdor,
            todayPeakOdor,
            currentOdorTimestamp,
            lastCommunicationAt: lastCommunicationDate ? lastCommunicationDate.toISOString() : null,

            // Last Cleaned information
            lastCleaned: lastCleanedDate || "Not cleaned yet",
            lastCleanedAt: lastCleanedDate,
            lastCleanedDate: lastCleanedDate,
            lastCleanedTimestamp: lastCleanedDate,
            lastCleanedByStaff,
            lastCleanedByStaffName,
            lastCleanedByStaffUserId,
            lastCleanedByStaffEmpId,

            // Staff assignment
            assignedStaffName: resolvedStaff?.name || "",
            assignedStaffId: resolvedStaff?._id ? resolvedStaff._id.toString() : "",
            assignedStaffUserId: resolvedStaff?.userId || "",
            assignedStaffEmpId: resolvedStaff?.empId || "",

            weeklyAnalysis: {
                counterHistory,
                odorHistory,
                ratingHistory,
                cleaningHistory
            },
            counterHistory,
            odorHistory,
            ratingHistory,
            cleaningHistory,
            staff: resolvedStaff,
            alerts: alertDocs,
            tasks: allCompletedTasks,
            sensorHistory: sensorLogs
        });
    } catch (error) {
        console.error("Error in getToiletDetails:", error);
        res.status(500).json({ success: false, message: "Server Error" });
    }
};

const getToiletAnalytics = async (req, res) => {
    try {
        const { deviceId } = req.params;
        const parseDate = value => {
            const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
            if (!match) return null;

            const year = Number(match[1]);
            const month = Number(match[2]);
            const day = Number(match[3]);
            const date = new Date(Date.UTC(year, month - 1, day));
            if (date.getUTCFullYear() !== year ||
                date.getUTCMonth() !== month - 1 ||
                date.getUTCDate() !== day) {
                return null;
            }
            return { year, month, day, date, key: match[0] };
        };

        const fromDate = parseDate(req.query.from);
        const toDate = parseDate(req.query.to);
        if (!fromDate || !toDate) {
            return res.status(400).json({ success: false, message: "Valid from and to dates (YYYY-MM-DD) are required" });
        }

        const dayMilliseconds = 24 * 60 * 60 * 1000;
        const rangeDays = Math.round((toDate.date - fromDate.date) / dayMilliseconds) + 1;
        if (rangeDays < 1) {
            return res.status(400).json({ success: false, message: "The end date must not be before the start date" });
        }
        if (rangeDays > 7) {
            return res.status(400).json({ success: false, message: "Analytics date range cannot exceed 7 days" });
        }

        const istOffset = 330 * 60 * 1000;
        const start = new Date(fromDate.date.getTime() - istOffset);
        const end = new Date(toDate.date.getTime() + dayMilliseconds - istOffset);
        const selectedDays = Array.from({ length: rangeDays }, (_, index) =>
            new Date(fromDate.date.getTime() + index * dayMilliseconds).toISOString().slice(0, 10)
        );
        const isObjectId = mongoose.Types.ObjectId.isValid(deviceId);
        const device = await Device.findOne({
            $or: isObjectId
                ? [{ _id: deviceId }, { deviceId }, { device_uid: deviceId }]
                : [{ deviceId }, { device_uid: deviceId }]
        }).select("_id deviceId device_uid");

        if (!device) {
            return res.status(404).json({ success: false, message: "Device not found" });
        }

        const deviceUids = [device.device_uid, device.deviceId].filter(Boolean);
        const deviceUidPatterns = deviceUids.map(uid =>
            new RegExp(`^${uid.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, "\\$&")}$`, "i")
        );
        const dateRange = { $gte: start, $lt: end };
        const deviceFilter = {
            $or: [
                { device: device._id },
                { device_uid: { $in: deviceUidPatterns } },
                { deviceId: { $in: deviceUidPatterns } }
            ]
        };

        const [sensorLogs, tasks] = await Promise.all([
            SensorData.find({
                $and: [
                    { $or: [{ device_uid: { $in: deviceUidPatterns } }, { deviceId: { $in: deviceUidPatterns } }] },
                    { timestamp: dateRange }
                ]
            }).sort({ timestamp: 1 }).lean(),
            Task.find({
                $and: [
                    deviceFilter,
                    { status: { $in: ["COMPLETED", "VERIFIED", "RESOLVED"] } },
                    {
                        $or: [
                            { completedAt: dateRange },
                            { verifiedAt: dateRange },
                            { submittedAt: dateRange },
                            { updatedAt: dateRange }
                        ]
                    }
                ]
            }).lean()
        ]);

        const counterDays = new Map();
        const odorDays = new Map();
        const ratingDays = new Map();
        const cleaningDays = new Map();
        const getIstDateKey = timestamp =>
            new Date(timestamp.getTime() + istOffset).toISOString().slice(0, 10);
        const getSensorValue = (preferred, fallback) => {
            const preferredValue = preferred == null ? null : Number(preferred);
            const fallbackValue = fallback == null ? null : Number(fallback);
            if (Number.isFinite(preferredValue) && preferredValue !== 0) return preferredValue;
            if (Number.isFinite(fallbackValue)) return fallbackValue;
            return Number.isFinite(preferredValue) ? preferredValue : null;
        };
        const addAverageValue = (days, dateKey, value) => {
            const bucket = days.get(dateKey) || { sum: 0, count: 0 };
            bucket.sum += value;
            bucket.count += 1;
            days.set(dateKey, bucket);
        };

        for (const log of sensorLogs) {
            const timestamp = new Date(log.timestamp || log.createdAt);
            if (Number.isNaN(timestamp.getTime()) || timestamp < start || timestamp >= end) continue;

            const dateKey = getIstDateKey(timestamp);
            const counter = getSensorValue(log.CounterValue, log.Counter);
            if (counter !== null) {
                const value = counter;
                counterDays.set(dateKey, Math.max(counterDays.get(dateKey) ?? value, value));
            }

            const odor = getSensorValue(log.OdorSensVal, log.OdorLevel);
            if (odor !== null) {
                addAverageValue(odorDays, dateKey, odor);
            }

            const feedback = Number(log.feedback);
            if (Number.isFinite(feedback) && feedback >= 0 && feedback <= 4) {
                addAverageValue(ratingDays, dateKey, ratingService.getFeedbackRating(feedback));
            }
        }

        for (const task of tasks) {
            const completedAt = task.completedAt || task.verifiedAt || task.submittedAt || task.updatedAt;
            if (!completedAt) continue;
            const timestamp = new Date(completedAt);
            if (Number.isNaN(timestamp.getTime()) || timestamp < start || timestamp >= end) continue;
            const dateKey = getIstDateKey(timestamp);
            cleaningDays.set(dateKey, (cleaningDays.get(dateKey) || 0) + 1);
        }

        const toPoints = (days, valueForBucket, emptyDaysAreData = false) =>
            selectedDays.map(dateKey => {
                const hasData = days.has(dateKey) || emptyDaysAreData;
                const [year, month, day] = dateKey.split("-").map(Number);
                const dayLabel = new Date(Date.UTC(year, month - 1, day, 12))
                    .toLocaleDateString("en-GB", { day: "2-digit", month: "short", timeZone: "UTC" });
                return {
                    day: dayLabel,
                    date: dateKey,
                    value: days.has(dateKey) ? valueForBucket(days.get(dateKey)) : 0,
                    hasData
                };
            });

        return res.status(200).json({
            success: true,
            from: fromDate.key,
            to: toDate.key,
            analytics: {
                counterHistory: toPoints(counterDays, value => value),
                odorHistory: toPoints(odorDays, bucket => Number((bucket.sum / bucket.count).toFixed(2))),
                ratingHistory: toPoints(ratingDays, bucket => Number((bucket.sum / bucket.count).toFixed(2))),
                cleaningHistory: toPoints(cleaningDays, value => value, true)
            }
        });
    } catch (error) {
        console.error("Error in getToiletAnalytics:", error);
        return res.status(500).json({ success: false, message: "Server Error" });
    }
};

const getToiletFeedbackCounts = async (req, res) => {
    try {
        const { deviceId } = req.params;
        const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(req.query.date || ""));
        if (!dateMatch) {
            return res.status(400).json({ success: false, message: "A valid date (YYYY-MM-DD) is required" });
        }

        const year = Number(dateMatch[1]);
        const month = Number(dateMatch[2]);
        const day = Number(dateMatch[3]);
        const calendarDate = new Date(Date.UTC(year, month - 1, day));
        if (calendarDate.getUTCFullYear() !== year ||
            calendarDate.getUTCMonth() !== month - 1 ||
            calendarDate.getUTCDate() !== day) {
            return res.status(400).json({ success: false, message: "Invalid calendar date" });
        }

        const start = new Date(Date.UTC(year, month - 1, day) - 330 * 60 * 1000);
        const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
        const isObjectId = mongoose.Types.ObjectId.isValid(deviceId);
        const device = await Device.findOne({
            $or: isObjectId
                ? [{ _id: deviceId }, { deviceId }, { device_uid: deviceId }]
                : [{ deviceId }, { device_uid: deviceId }]
        }).select("_id deviceId device_uid adminId");

        if (!device) {
            return res.status(404).json({ success: false, message: "Device not found" });
        }

        const deviceUids = [device.device_uid, device.deviceId].filter(Boolean);
        const deviceUidPatterns = deviceUids.map(uid =>
            new RegExp(`^${uid.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, "\\$&")}$`, "i")
        );
        const [sensorLogs, settings] = await Promise.all([
            SensorData.find({
                $and: [
                    { $or: [{ device_uid: { $in: deviceUidPatterns } }, { deviceId: { $in: deviceUidPatterns } }] },
                    { timestamp: { $gte: start, $lt: end } }
                ]
            }).lean(),
            Settings.findOne({ adminId: device.adminId || req.user.id }).lean()
                .then(result => result || Settings.findOne().lean())
        ]);

        const counts = { clean: 0, needsAttention: 0, critical: 0 };
        for (const log of sensorLogs) {
            const result = classifyTelemetry(
                log.feedback,
                log.Counter ?? log.CounterValue,
                log.OdorSensVal ?? log.OdorLevel,
                settings
            );
            if (result.status === "Critical") {
                counts.critical += 1;
            } else if (result.status === "Need Attention") {
                counts.needsAttention += 1;
            } else {
                counts.clean += 1;
            }
        }

        return res.status(200).json({
            success: true,
            date: dateMatch[0],
            counts: { ...counts, total: sensorLogs.length }
        });
    } catch (error) {
        console.error("Error in getToiletFeedbackCounts:", error);
        return res.status(500).json({ success: false, message: "Server Error" });
    }
};

const markToiletClean = async (req, res) => {
    try {
        const { deviceId } = req.params;
        const isObjectId = mongoose.Types.ObjectId.isValid(deviceId);
        const device = await Device.findOne({
            $or: isObjectId
                ? [{ _id: deviceId }, { deviceId }, { device_uid: deviceId }]
                : [{ deviceId }, { device_uid: deviceId }]
        });
        if (!device) return res.status(404).json({ success: false, message: "Device not found" });

        await LatestDeviceStatus.findOneAndUpdate(
            { $or: [{ device_uid: device.device_uid }, { deviceId: device.deviceId }] },
            { $set: { feedback: 0 } },
            { upsert: true, new: true }
        );

        res.status(200).json({ success: true, message: "Toilet marked as clean" });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: "Server Error" });
    }
};

const postToiletTelemetry = async (req, res) => {
    try {
        const { deviceId } = req.params;
        const { Counter, OdorSensVal, feedback } = req.body;

        const isObjectId = mongoose.Types.ObjectId.isValid(deviceId);
        const device = await Device.findOne({
            $or: isObjectId
                ? [{ _id: deviceId }, { deviceId }, { device_uid: deviceId }]
                : [{ deviceId }, { device_uid: deviceId }]
        });

        if (!device) return res.status(404).json({ success: false, message: "Device not found" });

        const now = new Date();
        const yyyy = now.getFullYear();
        const mm = String(now.getMonth() + 1).padStart(2, '0');
        const dd = String(now.getDate()).padStart(2, '0');
        const dateStr = `${yyyy}-${mm}-${dd}`;

        const sensorPayload = {
            device_uid: device.device_uid,
            deviceId: device.deviceId,
            device: device._id,
            Counter: Number(Counter) || 0,
            CounterValue: Number(Counter) || 0,
            OdorSensVal: Number(OdorSensVal) || 0,
            OdorLevel: Number(OdorSensVal) || 0,
            feedback: Number(feedback) || 0,
            timestamp: now,
            date: dateStr
        };

        await SensorData.create(sensorPayload);

        await LatestDeviceStatus.findOneAndUpdate(
            { $or: [{ device_uid: device.device_uid }, { deviceId: device.deviceId }] },
            { $set: sensorPayload },
            { upsert: true, new: true }
        );

        const Settings = require("../models/Settings");
        const adminSettings = device.adminId ? await Settings.findOne({ adminId: device.adminId }).lean() : await Settings.findOne().lean();
        const settings = adminSettings || { counterThreshold: 100, odorThreshold: 200 };

        const { classifyTelemetry } = require("../services/alertClassifier");
        const classification = classifyTelemetry(
            sensorPayload.feedback,
            sensorPayload.Counter,
            sensorPayload.OdorSensVal,
            settings
        );

        if (classification.status !== "CLEAN" && classification.alertCategory) {
            const alertService = require("../services/alertService");
            const notificationService = require("../services/notificationService");

            const { alert: alertDoc, isOverwritten } = await alertService.processOrCreateDeviceAlert({
                device_uid: device.device_uid,
                deviceId: device.deviceId,
                alertCategory: classification.alertCategory,
                alertType: classification.alertType,
                toiletStatus: classification.status,
                description: classification.description,
                feedback: sensorPayload.feedback,
                Counter: sensorPayload.Counter,
                OdorSensVal: sensorPayload.OdorSensVal,
                counterThreshold: classification.counterThreshold,
                odorThreshold: classification.odorThreshold,
                counterValue: classification.counterValue,
                odorValue: classification.odorValue,
                feedbackValue: classification.feedbackValue,
                counterSeverity: classification.counterSeverity,
                odorSeverity: classification.odorSeverity,
                feedbackSeverity: classification.feedbackSeverity,
                triggeredValues: classification.triggeredValues
            });

            const alertType = classification.alertType;

            await notificationService.handleMqttAlertNotification(sensorPayload, alertType, alertDoc);

            if (global.io) {
                const socketPayload = {
                    device_uid: device.device_uid,
                    alert_id: alertDoc._id,
                    type: alertType,
                    feedback: sensorPayload.feedback,
                    isOverwritten
                };
                global.io.emit("new_alert", socketPayload);
                if (device.adminId) {
                    global.io.to(`user_${device.adminId}`).emit("new_alert", socketPayload);
                }
                if (device.assignedStaff) {
                    global.io.to(`user_${device.assignedStaff}`).emit("new_alert", socketPayload);
                }
            }
        }

        if (global.io) {
            global.io.emit("device_status_update", sensorPayload);
        }

        res.status(200).json({ success: true, message: "Telemetry recorded successfully", data: sensorPayload });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: "Server Error" });
    }
};

module.exports = {
    getToiletDetails,
    getToiletAnalytics,
    getToiletFeedbackCounts,
    markToiletClean,
    postToiletTelemetry
};
