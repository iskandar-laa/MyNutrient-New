document.addEventListener("DOMContentLoaded", () => {
    // --- Word-by-word "pull up" entrance for the hero headline ---
    // Each word already sits in its own <span class="pull-word"> in the
    // HTML (see Welcome.html). Give each one an increasing transition
    // delay so they animate in one after another, left to right.
    const words = document.querySelectorAll("#heroHeadline .pull-word");
    words.forEach((word, index) => {
        word.style.transitionDelay = `${index * 0.08}s`;
    });

    // --- Fade-up entrance for the hero subtext + CTA button ---
    const subtext = document.getElementById("heroSubtext");
    const cta = document.getElementById("heroCta");
    if (subtext) subtext.style.transitionDelay = "0.5s";
    if (cta) cta.style.transitionDelay = "0.7s";

    // Everything above starts hidden via CSS (.pull-word / .fade-up-el
    // default to opacity: 0). Adding ".in-view" is what actually triggers
    // the transition. The double requestAnimationFrame makes sure the
    // browser has painted the hidden state at least once first — without
    // it, the transition can get skipped and elements just snap straight
    // to visible instead of animating in.
    requestAnimationFrame(() => {
        requestAnimationFrame(() => {
            words.forEach((word) => word.classList.add("in-view"));
            if (subtext) subtext.classList.add("in-view");
            if (cta) cta.classList.add("in-view");
        });
    });
});