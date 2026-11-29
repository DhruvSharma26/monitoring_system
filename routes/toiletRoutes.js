const express = require("express");

const router = express.Router();

const authMiddleware =
require("../middleware/authMiddleware");

const {
    getToiletDetails,
    getToiletAnalytics,
    getToiletFeedbackCounts,
    markToiletClean,
    postToiletTelemetry
} = require(
    "../controllers/toiletController"
);

router.get(
    "/:deviceId",
    authMiddleware,
    getToiletDetails
);

router.get(
    "/:deviceId/analytics",
    authMiddleware,
    getToiletAnalytics
);

router.get(
    "/:deviceId/feedback-counts",
    authMiddleware,
    getToiletFeedbackCounts
);

router.post(
    "/:deviceId/mark-clean",
    authMiddleware,
    markToiletClean
);

router.post(
    "/:deviceId/telemetry",
    authMiddleware,
    postToiletTelemetry
);

module.exports = router;