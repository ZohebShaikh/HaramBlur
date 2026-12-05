import {
    containsNsfw,
    containsGenderFace,
    Detector,
} from "./modules/detector.js";
import Queue from "./modules/queues.js";
import Settings from "./modules/settings.js";

var settings;
var queue;
var detector = new Detector();

const loadModels = async () => {
    try {
        await detector.initHuman();
        await detector.initNsfwModel();
        detector.human.events?.addEventListener("error", (e) => {
            chrome.runtime.sendMessage({ type: "reloadExtension" });
        });
    } catch (e) {
        console.log("Error loading models", e);
    }
};

const handleImageDetection = (request, sender, sendResponse) => {
    queue.add(
        request.image,
        (result) => {
            sendResponse(result);
        },
        (error) => {
            error.type = "error";
            sendResponse(error);
        }
    );
};
let activeFrame = false;
let frameImage = new Image();

const handleVideoDetection = async (request, sender, sendResponse) => {
    const { frame } = request;
    const { data, timestamp } = frame;
    if (activeFrame) {
        sendResponse({ result: "skipped" });
        return;
    }
    activeFrame = true;
    frameImage.onload = () => {
        runDetection(frameImage, true)
            .then((result) => {
                activeFrame = false;
                sendResponse({ type: "detectionResult", result, timestamp });
            })
            .catch((e) => {
                console.log("HB== error in detectImage", e);
                activeFrame = false;
                sendResponse({ result: "error" });
            });
    };
    frameImage.onerror = (e) => {
        console.log("HB== image error", e);
        activeFrame = false;
        sendResponse({ result: "error" });
    };
    frameImage.src = data;
};

const runDetection = async (img, isVideo = false) => {
    if (!settings?.shouldDetect() || !img) return false;
    const tensor = detector.human.tf.browser.fromPixels(img);
    // console.log("tensors count", human.tf.memory().numTensors);
    const nsfwResult = await detector.nsfwModelClassify(tensor);
    // console.log("offscreen nsfw result", nsfwResult);
    const strictness = settings.getStrictness() * (isVideo ? 0.75 : 1); // makes detection less strict for videos (to reduce false positives)
    if (containsNsfw(nsfwResult, strictness)) {
        detector.human.tf.dispose(tensor);
        return "nsfw";
    }
    if (!settings.shouldDetectGender()) {
        detector.human.tf.dispose(tensor);
        return false; // no need to run gender detection if it's not enabled
    }
    const predictions = await detector.humanModelClassify(tensor);
    // console.log("offscreen human result", predictions);
    detector.human.tf.dispose(tensor);
    if (
        containsGenderFace(
            predictions,
            settings.shouldDetectMale(),
            settings.shouldDetectFemale()
        )
    )
        return "face";
    return false;
};

const init = async () => {
    let _settings = await new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: "getSettings" }, (settings) => {
            resolve(settings);
        });
    });
    settings = await Settings.init(_settings["hb-settings"]);
    console.log("Settings loaded", settings);
    try {
        await loadModels();
        console.log("Models loaded", detector.human, detector.nsfwModel);
    } catch (error) {
        console.log("Error loading models", error);
        chrome.runtime.sendMessage({ type: "reloadExtension" });
        return;
    }

    queue = new Queue(runDetection);
};

// Listen right away and hold requests until the models are loaded; requests that
// arrived during startup used to get no response, so those images were never checked.
const ready = init();
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    const handler = {
        imageDetection: handleImageDetection,
        videoDetection: handleVideoDetection,
    }[request.type];
    if (!handler) return; // not ours: don't hold the channel open
    ready.then(() =>
        queue
            ? handler(request, sender, sendResponse)
            : sendResponse({ type: "error", message: "models not loaded" })
    );
    return true;
});
