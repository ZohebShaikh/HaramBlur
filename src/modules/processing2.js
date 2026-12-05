import {
    calcResize,
    loadVideo,
    getCanvas,
    requestIdleCB,
    canvToBlob,
    meta,
} from "./helpers";
import { removeBlurryStart } from "./style";
import { STATUSES } from "../constants.js";

const FRAME_RATE = 1000 / 25; // 25 fps

// threshold for number of consecutive frames that need to be positive for the image to be considered positive
const POSITIVE_THRESHOLD = 1; //at 25 fps, this is 0.04 seconds of consecutive positive detections
// threshold for number of consecutive frames that need to be negative for the image to be considered negative
const NEGATIVE_THRESHOLD = 3; //at 25 fps, this is 0.12 seconds of consecutive negative detections
/**
 * Object containing the possible results of image processing.
 * @typedef {Object} RESULTS
 * @property {string} CLEAR - Indicates that the image is clear and safe to display.
 * @property {string} NSFW - Indicates that the image contains NSFW content and should be blurred.
 * @property {string} FACE - Indicates that the image contains a face and should be blurred.
 * @property {string} ERROR - Indicates that an error occurred during processing.
 */
const RESULTS = {
    CLEAR: "CLEAR",
    NSFW: "NSFW",
    FACE: "FACE",
    ERROR: "ERROR",
};

const processImage = (node, STATUSES) => {
    try {
        meta(node).status = STATUSES.PROCESSING;
        chrome.runtime.sendMessage(
            {
                type: "imageDetection",
                image: {
                    src: node.currentSrc || node.src, // the srcset/<picture> image actually shown (#232)
                    width: node.width || node.naturalWidth,
                    height: node.height || node.naturalHeight,
                },
            },
            (response) => {
                // console.log("HB== handleElementProcessing", response, node)
                removeBlurryStart(node);
                if (response == null || response.type === "error") {
                    console.warn("HB==Error while processing image", response);
                    meta(node).status = STATUSES.ERROR;
                    return;
                }
                if (response === "face" || response === "nsfw") {
                    meta(node).status = STATUSES.PROCESSED;
                    node.classList.add("hb-blur");
                    meta(node).result = response;
                } else if (response == false) {
                    meta(node).status = STATUSES.PROCESSED;
                    node.classList.remove("hb-blur");
                    delete meta(node).result;
                } else {
                    console.warn(
                        "HB==Unknown response from processing image",
                        response
                    );
                    meta(node).status = STATUSES.ERROR;
                }
            }
        );
    } catch (e) {
        console.log("HB==ERROR", e);
    }
};

// A cross-origin video without CORS can't be read. We no longer set crossorigin
// (it reloads the video and breaks players), so such videos can't be analysed:
// keep them blurred. The user can still unblur via the right-click toggle.
const BLUR_UNREADABLE_VIDEOS = true;
const MAX_ERRORS = 10;

const processFrame = async (video, m) => {
    m.ctx.drawImage(video, 0, 0, m.canv.width, m.canv.height);
    // throws SecurityError if the canvas is tainted by a cross-origin video
    const blob = await canvToBlob(m.canv, { type: "image/jpeg", quality: 0.6 });
    const data = URL.createObjectURL(blob);
    const timestamp = video.currentTime;
    try {
        return await chrome.runtime.sendMessage({
            type: "videoDetection",
            frame: { data, timestamp },
        });
    } finally {
        URL.revokeObjectURL(data);
    }
};

const stopVideo = (video, m) => {
    cancelAnimationFrame(m.rafId);
    m.stopped = true;
    m.running = false;
};

const videoDetectionLoop = (video) => {
    const m = meta(video);
    if (m.stopped) return;
    if (video.paused || video.ended) {
        // resume when playback resumes, without clobbering the page's onplay
        video.addEventListener(
            "play",
            () =>
                (m.rafId = requestAnimationFrame(() =>
                    videoDetectionLoop(video)
                )),
            { once: true }
        );
        return;
    }
    m.rafId = requestAnimationFrame(() => videoDetectionLoop(video));

    if (m.status === STATUSES.DISABLED) {
        video.classList.remove("hb-blur");
        return;
    }
    const now = performance.now();
    if (m.busy || now - (m.prevTime ?? 0) < FRAME_RATE) return;
    m.prevTime = now;
    m.busy = true; // per video, so one video no longer starves the others

    processFrame(video, m)
        .then((response) => {
            const { result, timestamp } = response ?? {};
            if (result === "error" || !response)
                throw new Error("offscreen error");
            if (result === "skipped") return;
            if (video.currentTime - timestamp > 0.5) return; // stale frame
            removeBlurryStart(video); // keep the pre-blur until the first real verdict
            processVideoDetections(result, video);
        })
        .catch((error) => {
            if (error?.name === "SecurityError") {
                console.log("HB== video not readable (cross-origin)", video);
                removeBlurryStart(video);
                if (BLUR_UNREADABLE_VIDEOS) video.classList.add("hb-blur");
                return stopVideo(video, m);
            }
            m.errored = (m.errored ?? 0) + 1;
            if (m.errored > MAX_ERRORS) {
                console.log("HB== too many video errors, giving up", error);
                removeBlurryStart(video);
                stopVideo(video, m);
            }
        })
        .finally(() => (m.busy = false));
};

const processVideo = async (node) => {
    const m = meta(node);
    try {
        m.status = STATUSES.LOADING;
        await loadVideo(node);
        m.status = STATUSES.PROCESSING;
        const { newWidth, newHeight } = calcResize(
            node.videoWidth || node.clientWidth,
            node.videoHeight || node.clientHeight,
            "video"
        );
        // own small canvas per video; never resize the page's <video> (#155, #160, #141)
        m.canv = getCanvas(Math.round(newWidth), Math.round(newHeight), true);
        m.ctx = m.canv.getContext("2d", { alpha: false });
        if (m.running) return; // loop already running (src changed)
        m.running = true;
        m.stopped = false;
        requestIdleCB(() => videoDetectionLoop(node));
    } catch (e) {
        console.log("HB== processVideo error", e);
        removeBlurryStart(node);
    }
};

const processVideoDetections = (result, video) => {
    const prevResult = meta(video).result;
    const isPrevResultClear = prevResult === RESULTS.CLEAR || !prevResult;
    const currentPositiveCount = parseInt(video.HBpositiveCount ?? 0);
    const currentNegativeCount = parseInt(video.HBnegativeCount ?? 0);
    let shouldBlur = null;

    if (result === "nsfw") {
        meta(video).result = RESULTS.NSFW;
        video.HBpositiveCount = currentPositiveCount + !isPrevResultClear;
        video.HBnegativeCount = 0;
        // if the positive count is greater than the threshold (i.e it's not a momentary blip), add the blur
        if (currentPositiveCount + !isPrevResultClear >= POSITIVE_THRESHOLD) {
            // video.pause()
            shouldBlur = true;
            video.HBpositiveCount = 0;
        }
    } else if (result === "face") {
        meta(video).result = RESULTS.FACE;
        video.HBpositiveCount = currentPositiveCount + !isPrevResultClear;
        video.HBnegativeCount = 0;
        // if the positive count is greater than the threshold (i.e it's not a momentary blip), add the blur
        if (currentPositiveCount + !isPrevResultClear >= POSITIVE_THRESHOLD) {
            // video.pause()
            shouldBlur = true;
            video.HBpositiveCount = 0;
        }
    } else {
        meta(video).result = RESULTS.CLEAR;
        video.HBnegativeCount = currentNegativeCount + isPrevResultClear;
        video.HBpositiveCount = 0;
        // if the negative count is greater than the threshold (i.e it's not a momentary blip), remove the blur
        if (currentNegativeCount + isPrevResultClear >= NEGATIVE_THRESHOLD) {
            shouldBlur = false;
            video.HBnegativeCount = 0;
        }
    }

    if (shouldBlur !== null) {
        shouldBlur
            ? video.classList.add("hb-blur")
            : video.classList.remove("hb-blur");
    }
};
export { processImage, processVideo };
