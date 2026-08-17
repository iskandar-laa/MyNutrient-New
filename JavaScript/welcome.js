document.addEventListener("DOMContentLoaded", () => {
    // --- Floating leaf/pollen particles drifting across the hero ---
    spawnParticles(document.querySelector(".particles-layer"));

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

    // Everything above is VISIBLE by default in CSS — this script is what
    // makes them play an entrance animation, not what makes them appear at
    // all. So: add ".pre-animate" (hidden state) right now, force the
    // browser to register that hidden state via a double
    // requestAnimationFrame, then remove it — which is what actually
    // triggers the transition back to the default visible state. If this
    // script fails to load or errors out before this point, none of this
    // runs and the content just stays visible with no animation, instead
    // of being stuck invisible.
    const animatedEls = [...words, subtext, cta].filter(Boolean);
    animatedEls.forEach((el) => el.classList.add("pre-animate"));

    requestAnimationFrame(() => {
        requestAnimationFrame(() => {
            animatedEls.forEach((el) => el.classList.remove("pre-animate"));
        });
    });
});

/**
 * Fills the hero's particle layer with a randomized set of drifting
 * leaf/pollen blobs. Each one gets its own size, vertical position, speed,
 * sway, and a *negative* animation-delay — that last bit is what keeps them
 * from all starting in sync (a negative delay makes the browser act as if
 * the animation is already partway through, so particles appear at
 * scattered points along their path immediately on load instead of all
 * beginning together at the left edge).
 */
function spawnParticles(container, count = 16) {
    if (!container) return;

    const colors = [
        "rgba(241, 240, 228, 0.75)", // cream, matches the headline text
        "rgba(217, 243, 160, 0.7)",  // soft leaf green
        "rgba(232, 217, 160, 0.7)"   // warm gold
    ];

    for (let i = 0; i < count; i++) {
        const particle = document.createElement("div");
        particle.className = "particle";

        const size = 5 + Math.random() * 8;                    // 5-13px
        const top = Math.random() * 90;                         // 0-90% of hero height
        const duration = 14 + Math.random() * 12;                // 14-26s to cross
        const delay = -Math.random() * duration;                   // negative = starts mid-flight
        const sway = (Math.random() > 0.5 ? 1 : -1) * (10 + Math.random() * 25); // gentle up/down wobble
        const maxOpacity = 0.4 + Math.random() * 0.4;
        const color = colors[Math.floor(Math.random() * colors.length)];

        particle.style.setProperty("--size", `${size}px`);
        particle.style.setProperty("--top", `${top}%`);
        particle.style.setProperty("--duration", `${duration}s`);
        particle.style.setProperty("--delay", `${delay}s`);
        particle.style.setProperty("--sway", `${sway}px`);
        particle.style.setProperty("--max-opacity", maxOpacity);
        particle.style.setProperty("--color", color);

        container.appendChild(particle);
    }
}