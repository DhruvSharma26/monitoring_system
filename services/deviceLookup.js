const mongoose = require("mongoose");

const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const deviceIdentifierRegex = value =>
    new RegExp(`^${escapeRegex(value)}$`, "i");

const buildDeviceLookupQuery = identifier => {
    const alternatives = [
        { deviceId: deviceIdentifierRegex(identifier) },
        { device_uid: deviceIdentifierRegex(identifier) }
    ];

    if (mongoose.Types.ObjectId.isValid(identifier)) {
        alternatives.unshift({ _id: identifier });
    }

    return { $or: alternatives };
};

module.exports = {
    buildDeviceLookupQuery,
    deviceIdentifierRegex
};
