// style.js
// This module exports the style sheet and blur effect functions

import { listenToEvent } from "./helpers.js";

let sheet, _settings;

// adoptedStyleSheets: no <style> node in <head>, so Turbo/SPA head merges can't
// remove it and hydration never sees it (#235, #205). Falls back to a <style>.
const getSheet = () => {
    if (sheet) return sheet;
    try {
        sheet = new CSSStyleSheet();
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    } catch {
        const el = document.createElement("style");
        (document.head || document.documentElement).appendChild(el);
        sheet = { replaceSync: (css) => (el.textContent = css) };
    }
    return sheet;
};

const setStyle = ({ detail: settings }) => {
    _settings = settings;
    if (!_settings.shouldDetect()) {
        getSheet().replaceSync("");
        setHoverTracking(false);
        return;
    }
    const gray = _settings.isGray();
    const blur = `blur(${_settings.getBlurAmount()}px) ${gray ? "grayscale(100%)" : ""}`;
    const unblur = `blur(0px) ${gray ? "grayscale(0%)" : ""}`;

    const blurSelectors = [];
    if (_settings.shouldBlurImages()) blurSelectors.push("img.hb-blur");
    if (_settings.shouldBlurVideos()) blurSelectors.push("video.hb-blur");

    // .hb-hover is set by the pointer tracker below: plain :hover never fires
    // when the site puts an overlay on top of the media (#132, #222)
    const unblurSelectors = [];
    if (_settings.shouldUnblurImages())
        unblurSelectors.push(
            "img.hb-blur.hb-hover",
            "img.hb-blur-temp.hb-hover"
        );
    if (_settings.shouldUnblurVideos())
        unblurSelectors.push(
            "video.hb-blur.hb-hover",
            "video.hb-blur-temp.hb-hover"
        );

    let css = "";
    if (blurSelectors.length)
        css += `${blurSelectors.join(", ")} {
            filter: ${blur} !important;
            transition: filter 0.1s ease !important;
            opacity: unset !important;
        }`;
    // pre-blur ("blur media on load"): stays on until a verdict arrives,
    // instead of the old 7s animation that unblurred by itself (#67, #111, #174)
    css += `.hb-blur-temp { filter: ${blur} !important; }`;
    if (unblurSelectors.length)
        css += `${unblurSelectors.join(", ")} {
            filter: ${unblur} !important;
            transition: filter 0.5s ease !important;
            transition-delay: 1s !important;
        }`;
    getSheet().replaceSync(css);
    setHoverTracking(unblurSelectors.length > 0);
};

let hovered, pending, tracking;
const onPointerMove = (e) => {
    if (pending) return;
    pending = requestAnimationFrame(() => {
        pending = null;
        const target = document
            .elementsFromPoint(e.clientX, e.clientY)
            .find(
                (el) =>
                    (el.tagName === "IMG" || el.tagName === "VIDEO") &&
                    (el.classList.contains("hb-blur") ||
                        el.classList.contains("hb-blur-temp"))
            );
        if (target === hovered) return;
        hovered?.classList.remove("hb-hover");
        target?.classList.add("hb-hover");
        hovered = target;
    });
};
const setHoverTracking = (on) => {
    if (on === !!tracking) return;
    tracking = on;
    if (on)
        document.addEventListener("pointermove", onPointerMove, {
            passive: true,
        });
    else {
        document.removeEventListener("pointermove", onPointerMove);
        hovered?.classList.remove("hb-hover");
        hovered = null;
    }
};

const applyBlurryStart = (node) => {
    if (_settings?.isBlurryStartMode()) {
        node.classList.add("hb-blur-temp");
    }
};

const removeBlurryStart = (node) => {
    node.classList.remove("hb-blur-temp");
};

const attachStyleListener = () => {
    listenToEvent("settingsLoaded", ({ detail }) => (_settings = detail));
    listenToEvent("toggleOnOffStatus", setStyle);
    listenToEvent("changeBlurAmount", setStyle);
    listenToEvent("changeGray", setStyle);
    listenToEvent("changeStyle", setStyle);
};

export { attachStyleListener, applyBlurryStart, removeBlurryStart };
