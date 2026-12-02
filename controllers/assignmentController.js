const mongoose = require("mongoose");
const Assignment = require("../models/Assignment");
const Device = require("../models/Device");
const User = require("../models/User");

const getAdminDeviceIds = async (adminId) => {
    if (!adminId) return [];

    const adminConditions = [{ adminId }];
    if (mongoose.Types.ObjectId.isValid(adminId)) {
        adminConditions.push({ adminId: new mongoose.Types.ObjectId(adminId) });
    }

    const devices = await Device.find({
        $or: adminConditions,
        isRemoved: { $ne: true }
    }).select("_id");
    return devices.map(device => device._id);
};

const findAdminDevice = async (deviceId, adminId) => {
    if (!adminId) return null;

    const isObjectId = mongoose.Types.ObjectId.isValid(deviceId);
    const escapedId = deviceId.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
    return Device.findOne({
        $or: [
            ...(isObjectId ? [{ _id: deviceId }] : []),
            { deviceId },
            { device_uid: deviceId },
            { deviceId: { $regex: new RegExp(`^${escapedId}$`, 'i') } },
            { device_uid: { $regex: new RegExp(`^${escapedId}$`, 'i') } }
        ],
        adminId,
        isRemoved: { $ne: true }
    });
};

const findAdminStaff = async (staffId, adminId, adminDeviceIds) => {
    if (!adminId) return null;

    const isObjectId = mongoose.Types.ObjectId.isValid(staffId);
    const isAdminObjectId = mongoose.Types.ObjectId.isValid(adminId);
    const adminConditions = [
        { adminId },
        { admin_id: adminId },
        { admin: adminId },
        { created_by: adminId },
        { assignedDevice: { $in: adminDeviceIds } }
    ];
    if (isAdminObjectId) {
        const adminObjectId = new mongoose.Types.ObjectId(adminId);
        adminConditions.push(
            { adminId: adminObjectId },
            { admin_id: adminObjectId },
            { admin: adminObjectId }
        );
    }

    return User.findOne({
        role: { $regex: /^staff$/i },
        $and: [
            {
                $or: [
                    ...(isObjectId ? [{ _id: staffId }] : []),
                    { userId: staffId },
                    { email: staffId },
                    { empId: staffId }
                ]
            },
            { $or: adminConditions }
        ]
    });
};

// Assign multiple devices to a staff member
const assignDevicesToStaff = async (req, res) => {
    try {
        const staffIdInput = req.body.staffId || req.body.staff_id || req.body.staff;
        const deviceIdsInput = req.body.deviceIds || req.body.deviceId || req.body.device_id || req.body.devices;

        if (!staffIdInput) {
            return res.status(400).json({
                success: false,
                message: "Staff ID is required"
            });
        }

        let deviceIdsArray = [];
        if (Array.isArray(deviceIdsInput)) {
            deviceIdsArray = deviceIdsInput.filter(Boolean);
        } else if (typeof deviceIdsInput === "string" && deviceIdsInput.trim().length > 0) {
            deviceIdsArray = [deviceIdsInput.trim()];
        }

        if (deviceIdsArray.length === 0) {
            return res.status(400).json({
                success: false,
                message: "At least one Device ID is required for assignment"
            });
        }

        const adminId = req.user ? (req.user.id || req.user._id) : null;
        const adminDeviceIds = await getAdminDeviceIds(adminId);
        const staff = await findAdminStaff(staffIdInput, adminId, adminDeviceIds);

        if (!staff) {
            return res.status(404).json({
                success: false,
                message: `Staff member not found for specified ID '${staffIdInput}'`
            });
        }

        const now = new Date();
        const createdAssignments = [];
        const devices = [];

        for (const devIdInput of deviceIdsArray) {
            const devClean = String(devIdInput).trim();
            const device = await findAdminDevice(devClean, adminId);

            if (!device) {
                return res.status(404).json({
                    success: false,
                    message: `Device '${devClean}' not found or unauthorized`
                });
            }
            devices.push(device);
        }

        for (const device of devices) {
            // Deactivate any existing active assignment for this device
            await Assignment.updateMany(
                { device: device._id, status: "ACTIVE" },
                { $set: { status: "INACTIVE", unassignedAt: now } }
            );

            // Create new active assignment
            const newAssignment = await Assignment.create({
                staff: staff._id,
                device: device._id,
                adminId: adminId,
                status: "ACTIVE",
                assignedAt: now
            });

            const oldStaffId = device.assignedStaff ? device.assignedStaff.toString() : null;
            // Update Device's assignedStaff pointer
            device.assignedStaff = staff._id;
            await device.save();

            // Reassign open tasks for this device if staff changed
            if (oldStaffId && oldStaffId !== staff._id.toString()) {
                try {
                    const Task = require("../models/Task");
                    const notificationService = require("../services/notificationService");
                    const oldStaffUser = await User.findById(oldStaffId);
                    const openTasks = await Task.find({ device: device._id, status: "ASSIGNED", startedAt: { $exists: false } });

                    for (const openTask of openTasks) {
                        if (openTask.staff && !openTask.startedAt && openTask.staff.toString() !== staff._id.toString()) {
                            const taskOldStaffId = openTask.staff.toString();
                            const taskOldStaffUser = taskOldStaffId === oldStaffId ? oldStaffUser : await User.findById(taskOldStaffId);

                            openTask.staff = staff._id;
                            openTask.reassignedAt = now;
                            openTask.timeline.push({
                                status: "REASSIGNED",
                                timestamp: now,
                                prevStaff: taskOldStaffId,
                                newStaff: staff._id.toString(),
                                notes: `Reassigned due to device assignment change to ${staff.name || staff.userId}`
                            });
                            await openTask.save();

                            if (taskOldStaffUser && staff) {
                                await notificationService.sendTaskReassignedNotification(openTask, taskOldStaffUser, staff, device);
                            }
                        }
                    }
                } catch (tErr) {
                    console.log("Error reassigning open tasks during device assignment:", tErr.message);
                }
            }

            createdAssignments.push(newAssignment);
        }

        if (global.io) {
            global.io.emit("assignments_updated", { staffId: staff._id, count: createdAssignments.length });
        }

        return res.status(200).json({
            success: true,
            message: `Successfully assigned ${createdAssignments.length} device(s) to staff ${staff.name || staff.userId || staff.empId}`,
            count: createdAssignments.length,
            assignments: createdAssignments
        });
    } catch (error) {
        console.error("Error in assignDevicesToStaff:", error);
        return res.status(500).json({ success: false, message: error.message || "Server Error" });
    }
};

// Get all assignments grouped by staff
const getAllAssignments = async (req, res) => {
    try {
        const adminId = req.user ? (req.user.id || req.user._id) : null;
        const isObjectId = mongoose.Types.ObjectId.isValid(adminId);
        const myDeviceIds = await getAdminDeviceIds(adminId);

        let adminStaff = [];
        if (adminId) {
            adminStaff = await User.find({
                role: { $regex: /^staff$/i },
                $or: [
                    { adminId: adminId },
                    { admin_id: adminId },
                    { admin: adminId },
                    { created_by: adminId },
                    ...(isObjectId ? [
                        { adminId: new mongoose.Types.ObjectId(adminId) },
                        { admin_id: new mongoose.Types.ObjectId(adminId) },
                        { admin: new mongoose.Types.ObjectId(adminId) }
                    ] : []),
                    { assignedDevice: { $in: myDeviceIds } }
                ]
            }).select("name empId userId email mobile designation").lean();
        }



        const activeAssignments = await Assignment.find({
            device: { $in: myDeviceIds },
            status: "ACTIVE"
        })
            .populate("staff", "name empId userId email mobile designation")
            .populate("device", "deviceId device_uid locationName location floor status")
            .sort({ assignedAt: -1 });

        const staffMap = new Map();

        for (const s of adminStaff) {
            if (!s || !s._id) continue;
            staffMap.set(s._id.toString(), {
                staff: s,
                assignedDevices: [],
                deviceCount: 0,
                lastAssignedAt: null
            });
        }

        for (const asgn of activeAssignments) {
            if (!asgn.staff || !asgn.device) continue;
            const staffIdStr = asgn.staff._id.toString();
            
            if (staffMap.has(staffIdStr)) {
                const item = staffMap.get(staffIdStr);
                item.assignedDevices.push({
                    assignmentId: asgn._id,
                    device: asgn.device,
                    assignedAt: asgn.assignedAt
                });
                item.deviceCount = item.assignedDevices.length;
                if (!item.lastAssignedAt || asgn.assignedAt > item.lastAssignedAt) {
                    item.lastAssignedAt = asgn.assignedAt;
                }
            }
        }

        const result = Array.from(staffMap.values());

        return res.status(200).json({
            success: true,
            count: result.length,
            assignments: result
        });
    } catch (error) {
        console.error("Error in getAllAssignments:", error);
        return res.status(500).json({ success: false, message: "Server Error" });
    }
};

// Get devices assigned to a specific staff
const getStaffAssignments = async (req, res) => {
    try {
        const staffIdParam = req.params.staffId;
        const adminId = req.user ? (req.user.id || req.user._id) : null;
        const adminDeviceIds = await getAdminDeviceIds(adminId);
        const staff = await findAdminStaff(staffIdParam, adminId, adminDeviceIds);

        if (!staff) {
            return res.status(404).json({ success: false, message: "Staff member not found" });
        }

        const assignments = await Assignment.find({
            staff: staff._id,
            device: { $in: adminDeviceIds },
            status: "ACTIVE"
        })
            .populate("device")
            .sort({ assignedAt: -1 });

        return res.status(200).json({
            success: true,
            staff: { _id: staff._id, name: staff.name, userId: staff.userId, empId: staff.empId },
            count: assignments.length,
            assignedDevices: assignments.map(a => a.device)
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Server Error" });
    }
};

// Unassign a device from staff
const unassignDevice = async (req, res) => {
    try {
        const targetDeviceId = req.body.deviceId || req.body.device_id || req.params.deviceId;

        if (!targetDeviceId) {
            return res.status(400).json({ success: false, message: "Device ID is required" });
        }

        const devClean = String(targetDeviceId).trim();
        const adminId = req.user ? (req.user.id || req.user._id) : null;
        const device = await findAdminDevice(devClean, adminId);

        if (!device) {
            return res.status(404).json({ success: false, message: "Device not found" });
        }

        const now = new Date();
        await Assignment.updateMany(
            { device: device._id, status: "ACTIVE" },
            { $set: { status: "INACTIVE", unassignedAt: now } }
        );

        device.assignedStaff = null;
        await device.save();
        await User.updateMany(
            { assignedDevice: device._id },
            { $unset: { assignedDevice: 1 } }
        );

        if (global.io) {
            global.io.emit("assignments_updated", { deviceId: device._id });
        }

        return res.status(200).json({
            success: true,
            message: "Device unassigned successfully",
            device
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Server Error" });
    }
};

// Reassign a device to a new staff member
const reassignDevice = async (req, res) => {
    try {
        const deviceIdInput = req.body.deviceId || req.body.device_id;
        const newStaffIdInput = req.body.newStaffId || req.body.staffId || req.body.staff_id;

        if (!deviceIdInput || !newStaffIdInput) {
            return res.status(400).json({ success: false, message: "Device ID and new Staff ID are required" });
        }

        const devClean = String(deviceIdInput).trim();
        const adminId = req.user ? (req.user.id || req.user._id) : null;
        const adminDeviceIds = await getAdminDeviceIds(adminId);
        const device = await findAdminDevice(devClean, adminId);

        if (!device) {
            return res.status(404).json({ success: false, message: "Device not found" });
        }

        const newStaff = await findAdminStaff(
            newStaffIdInput,
            adminId,
            adminDeviceIds
        );

        if (!newStaff) {
            return res.status(404).json({ success: false, message: "New Staff member not found" });
        }

        const now = new Date();
        const oldStaffId = device.assignedStaff ? device.assignedStaff.toString() : null;

        // Deactivate current active assignments
        await Assignment.updateMany(
            { device: device._id, status: "ACTIVE" },
            { $set: { status: "INACTIVE", unassignedAt: now } }
        );

        // Create new assignment
        const newAssignment = await Assignment.create({
            staff: newStaff._id,
            device: device._id,
            adminId: adminId,
            status: "ACTIVE",
            assignedAt: now
        });

        device.assignedStaff = newStaff._id;
        await device.save();

        // Reassign any open tasks for this device if assigned staff changed
        if (oldStaffId && oldStaffId !== newStaff._id.toString()) {
            try {
                const Task = require("../models/Task");
                const notificationService = require("../services/notificationService");
                const oldStaffUser = await User.findById(oldStaffId);
                const openTasks = await Task.find({ device: device._id, status: "ASSIGNED", startedAt: { $exists: false } });

                for (const openTask of openTasks) {
                    if (openTask.staff && !openTask.startedAt && openTask.staff.toString() !== newStaff._id.toString()) {
                        const taskOldStaffId = openTask.staff.toString();
                        const taskOldStaffUser = taskOldStaffId === oldStaffId ? oldStaffUser : await User.findById(taskOldStaffId);

                        openTask.staff = newStaff._id;
                        openTask.reassignedAt = now;
                        openTask.timeline.push({
                            status: "REASSIGNED",
                            timestamp: now,
                            prevStaff: taskOldStaffId,
                            newStaff: newStaff._id.toString(),
                            notes: `Reassigned due to device reassignment to ${newStaff.name || newStaff.userId}`
                        });
                        await openTask.save();

                        if (taskOldStaffUser && newStaff) {
                            await notificationService.sendTaskReassignedNotification(openTask, taskOldStaffUser, newStaff, device);
                        }
                    }
                }
            } catch (tErr) {
                console.log("Error reassigning open tasks during device reassignment:", tErr.message);
            }
        }

        if (global.io) {
            global.io.emit("assignments_updated", { deviceId: device._id, newStaffId: newStaff._id });
        }

        return res.status(200).json({
            success: true,
            message: `Device reassigned to ${newStaff.name || newStaff.userId || newStaff.empId}`,
            assignment: newAssignment
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Server Error" });
    }
};

module.exports = {
    assignDevicesToStaff,
    getAllAssignments,
    getStaffAssignments,
    unassignDevice,
    reassignDevice
};
