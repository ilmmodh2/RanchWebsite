/* ============================================
   RANCH 105 — Motion layer
   Adds feel, never behaviour. Loaded after the page script on every page;
   each part checks that its elements exist. Timings follow HyperFrames'
   motion craft (long-tailed arrivals, short exits, 60-120 ms word staggers,
   springs at ~0.75 damping) and the taste skill's place motion (the hero
   enters once, two dealt moments: word-highlight and picture-develops,
   a hover layer that answers the pointer). Nothing runs under reduced motion.
   ============================================ */

/* Remember where this visit came from (first UTM tags only), so a booking
   inquiry can say "Instagram bio link" without storing anything personal. */
(function () {
    try {
        var q = new URLSearchParams(location.search), keep = {};
        ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content'].forEach(function (k) { if (q.get(k)) keep[k] = q.get(k).slice(0, 60); });
        if (Object.keys(keep).length && !sessionStorage.getItem('r105_utm')) sessionStorage.setItem('r105_utm', JSON.stringify(keep));
    } catch (e) { /* storage blocked: skip */ }
})();

(function () {
    // iPhone Safari won't paint a frame of a video that has never played, so a
    // scroll-scrubbed video stays blank. Play each one for an instant (it is muted
    // and inline, so this is allowed), pause it, and let the scroll take over.
    function primeScrubVideos() {
        document.querySelectorAll('#frontIntroVideo, #lazyRiverVideo').forEach(function (v) {
            if (v.dataset.primed) return;
            var p = v.play();
            if (p && p.then) {
                p.then(function () { v.pause(); v.dataset.primed = '1'; }).catch(function () {});
            } else { v.pause(); }
        });
    }
    document.addEventListener('DOMContentLoaded', primeScrubVideos);
    ['touchstart', 'pointerdown', 'scroll'].forEach(function (ev) {
        window.addEventListener(ev, primeScrubVideos, { once: true, passive: true });
    });

    if (!window.gsap) return;
    var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce) return;
    if (window.ScrollTrigger) gsap.registerPlugin(ScrollTrigger);

    var finePointer = window.matchMedia('(hover: hover) and (pointer: fine)').matches;

    function splitInto(el, unit) {
        // Wraps letters or words in spans; the element keeps its text for screen readers.
        if (!el || el.dataset.hfSplit) return [];
        var text = el.textContent;
        el.dataset.hfSplit = unit;
        el.setAttribute('aria-label', text.trim());
        el.textContent = '';
        var parts = unit === 'letter' ? Array.from(text) : text.split(/(\s+)/);
        var spans = [];
        parts.forEach(function (part) {
            if (/^\s+$/.test(part) || part === ' ') {
                el.appendChild(document.createTextNode(part));
                return;
            }
            if (!part) return;
            var s = document.createElement('span');
            s.className = unit === 'letter' ? 'hf-letter' : 'hf-word';
            s.setAttribute('aria-hidden', 'true');
            s.textContent = part;
            el.appendChild(s);
            spans.push(s);
        });
        return spans;
    }

    document.addEventListener('DOMContentLoaded', function () {

        // 1. Landing. The curtain's mark draws itself in CSS from the first paint
        //    (house mark, name, loading line). Here we wait until the line has filled and
        //    the fonts are in, then lift the curtain like a blind while the ranch
        //    eases back from a slight zoom and the hero name rises out of its line.
        //    Plays once per visit; the head script hides the curtain on later loads.
        var curtain = document.querySelector('.hf-curtain');
        var landed = document.documentElement.classList.contains('hf-landed');
        try { sessionStorage.setItem('r105-landed', '1'); } catch (e) {}
        if (curtain && !landed) {
            curtain.style.animation = 'none'; // the script is here, so the CSS fallback is not needed
            var heroVideo = document.querySelector('.hero-video-sticky video');
            var heroName = document.querySelector('.hero-name');
            var navbar = document.getElementById('navbar');
            var letters = heroName ? splitInto(heroName, 'letter') : [];
            gsap.set(letters, { yPercent: 110 });
            if (heroVideo) gsap.set(heroVideo, { scale: 1.12 });
            if (navbar) gsap.set(navbar, { yPercent: -100 });
            // The page script fades in the subtitle, tagline and scroll cue on load;
            // hold that timeline and start it as the name lands.
            var heroIntro = null;
            gsap.getTweensOf('.hero-subtitle').forEach(function (tw) {
                if (tw.parent && tw.parent !== gsap.globalTimeline) heroIntro = tw.parent;
            });
            if (heroIntro) heroIntro.pause(0);

            var minShow = 1450; // ms from navigation: lets the loading line finish
            var fontsReady = (document.fonts && document.fonts.ready) ? document.fonts.ready : Promise.resolve();
            var timeout = new Promise(function (r) { setTimeout(r, 1500); });
            var lifted = false;
            Promise.race([fontsReady, timeout]).then(function () {
                setTimeout(lift, Math.max(0, minShow - performance.now()));
            });
            // Never leave a visitor behind the curtain, whatever the device is doing.
            setTimeout(function () {
                if (curtain.classList.contains('is-done')) return;
                lift();
                curtain.classList.add('is-done');
                gsap.set(letters, { yPercent: 0 });
                if (navbar) gsap.set(navbar, { clearProps: 'transform' });
                if (heroVideo) gsap.set(heroVideo, { clearProps: 'transform' });
                if (heroIntro) heroIntro.progress(1);
            }, 6000);

            function lift() {
                if (lifted) return;
                lifted = true;
                var mark = curtain.querySelector('.hf-curtain-mark');
                var line = curtain.querySelector('.hf-curtain-line');
                var tl = gsap.timeline({ onComplete: function () { curtain.classList.add('is-done'); } });
                tl.to([mark, line], { y: -24, opacity: 0, duration: 0.45, ease: 'power2.in', stagger: 0.04 }, 0)
                  .fromTo(curtain, { clipPath: 'inset(0% 0% 0% 0%)' }, { clipPath: 'inset(0% 0% 100% 0%)', duration: 0.95, ease: 'expo.inOut' }, 0.25);
                if (heroVideo) tl.to(heroVideo, { scale: 1, duration: 1.8, ease: 'expo.out', clearProps: 'transform' }, 0.35);
                if (letters.length) tl.to(letters, { yPercent: 0, duration: 1, ease: 'expo.out', stagger: 0.05 }, 0.6);
                if (navbar) tl.to(navbar, { yPercent: 0, duration: 0.8, ease: 'expo.out', clearProps: 'transform' }, 0.9);
                if (heroIntro) tl.add(function () { heroIntro.restart(); }, 0.8);
            }

        }

        // 1b. Page titles on booking, gallery and FAQ: words sharpen in, 90 ms apart.
        var pageTitle = document.querySelector('.booking-hero-title, .gallery-hero-title');
        if (pageTitle) {
            gsap.fromTo(splitInto(pageTitle, 'word'),
                { opacity: 0, filter: 'blur(8px)', yPercent: 30 },
                { opacity: 1, filter: 'blur(0px)', yPercent: 0, duration: 0.85, ease: 'expo.out', stagger: 0.09, delay: 0.25,
                  clearProps: 'filter' });
        }

        // 1c. A thin orange reading line under the top edge tracks the scroll.
        if (window.ScrollTrigger) {
            var bar = document.createElement('div');
            bar.className = 'hf-progress';
            bar.setAttribute('aria-hidden', 'true');
            document.body.appendChild(bar);
            gsap.to(bar, { scaleX: 1, ease: 'none',
                scrollTrigger: { trigger: document.documentElement, start: 'top top', end: 'bottom bottom', scrub: 0.3 } });
        }

        // 2. Intro heading: word-highlight moment. Words go from pale to their ink as
        //    the heading crosses the screen, and run back on the way up.
        var introHeads = document.querySelectorAll('.intro-content h2');
        if (introHeads.length && window.ScrollTrigger) {
            var words = [];
            introHeads.forEach(function (h) {
                var finalColor = getComputedStyle(h).color;
                splitInto(h, 'word').forEach(function (w) {
                    w.dataset.hfColor = finalColor;
                    words.push(w);
                });
            });
            gsap.set(words, { color: 'rgba(255, 255, 255, 0.2)' });
            var tl = gsap.timeline({
                scrollTrigger: { trigger: '.intro-content', start: 'top 78%', end: 'bottom 45%', scrub: 0.6 }
            });
            words.forEach(function (w, i) {
                tl.to(w, { color: w.dataset.hfColor, duration: 1, ease: 'none' }, i * 0.55);
            });
        }

        // 3. Section titles sharpen in from an 8px blur (the script already fades them).
        if (window.ScrollTrigger) {
            gsap.utils.toArray('.section-title, .cta-title').forEach(function (t) {
                gsap.fromTo(t, { filter: 'blur(8px)' }, {
                    filter: 'blur(0px)', duration: 0.7, ease: 'power3.out', clearProps: 'filter',
                    scrollTrigger: { trigger: t, start: 'top 88%', toggleActions: 'play none none reverse' }
                });
            });
        }

        // 4. Photos wipe open inside their frames as their cards arrive, then settle from 1.08.
        if (window.ScrollTrigger) {
            gsap.utils.toArray('.amenity-photo, .experience-photo').forEach(function (frame, i) {
                var img = frame.querySelector('img');
                gsap.set(frame, { clipPath: 'inset(0% 0% 100% 0%)' });
                if (img) gsap.set(img, { scale: 1.08 });
                ScrollTrigger.create({
                    trigger: frame,
                    start: 'top 92%',
                    once: true,
                    onEnter: function () {
                        var d = (i % 3) * 0.08;
                        gsap.to(frame, { clipPath: 'inset(0% 0% 0% 0%)', duration: 1.1, ease: 'expo.out', delay: d,
                            onComplete: function () { frame.style.clipPath = ''; } });
                        if (img) gsap.to(img, { scale: 1, duration: 1.6, ease: 'expo.out', delay: d, clearProps: 'transform' });
                    }
                });
            });
        }

        // 4b. Amenity list: each group's items arrive 50 ms apart as the group comes in.
        if (window.ScrollTrigger) {
            gsap.utils.toArray('.amenity-group').forEach(function (g, gi) {
                gsap.from(g.querySelectorAll('h3, li'), {
                    opacity: 0, y: 14, duration: 0.7, ease: 'expo.out', stagger: 0.05, delay: (gi % 4) * 0.08,
                    scrollTrigger: { trigger: g, start: 'top 88%', once: true }
                });
            });
        }

        // 4c. Weddings page: copy and photo arrive together.
        if (document.body.classList.contains('weddings-page')) {
            gsap.from('.weddings-text > *', { opacity: 0, y: 18, duration: 0.8, ease: 'expo.out', stagger: 0.07, delay: 0.45 });
        }

        // 5. Weddings photo: picture-develops moment, once — grey print to full colour.
        var wedding = document.querySelector('.weddings-photo img');
        if (wedding && window.ScrollTrigger) {
            gsap.set(wedding, { filter: 'grayscale(1) contrast(0.85) brightness(1.12)', scale: 1.06 });
            ScrollTrigger.create({
                trigger: wedding,
                start: 'top 75%',
                once: true,
                onEnter: function () {
                    gsap.to(wedding, { filter: 'grayscale(0) contrast(1) brightness(1)', scale: 1, duration: 1.6, ease: 'power2.inOut',
                        clearProps: 'filter,transform' });
                }
            });
        }

        // 6. Buttons lean toward the pointer and spring back (mouse only). Uses the CSS
        //    `translate` property, so the hover lift in the stylesheet still composes.
        if (finePointer) {
            var magnets = document.querySelectorAll('.nav-links .nav-book-btn, .btn-primary, .btn-book-large, .intro-cta, .btn-book-direct, .btn-book-airbnb, .btn-submit, .floating-book-btn');
            magnets.forEach(function (btn) {
                btn.classList.add('hf-magnetic');
                btn.addEventListener('pointermove', function (e) {
                    var r = btn.getBoundingClientRect();
                    var dx = e.clientX - (r.left + r.width / 2);
                    var dy = e.clientY - (r.top + r.height / 2);
                    gsap.to(btn, { '--mx': (dx * 0.18).toFixed(1) + 'px', '--my': (dy * 0.3).toFixed(1) + 'px', duration: 0.35, ease: 'power3.out', overwrite: 'auto' });
                });
                btn.addEventListener('pointerleave', function () {
                    gsap.to(btn, { '--mx': '0px', '--my': '0px', duration: 0.9, ease: 'elastic.out(1, 0.45)', overwrite: 'auto' });
                });
            });
        }

        // 7. Reviews keep gliding after a drag and ease to a stop.
        var track = document.getElementById('reviewsTrack');
        if (track) {
            var lastX = 0, lastT = 0, v = 0, raf = 0;
            track.addEventListener('mousedown', function () {
                cancelAnimationFrame(raf);
                lastX = track.scrollLeft; lastT = performance.now(); v = 0;
            });
            track.addEventListener('mousemove', function () {
                if (!track.classList.contains('dragging')) return;
                var now = performance.now();
                var dt = Math.max(1, now - lastT);
                v = 0.8 * ((track.scrollLeft - lastX) / dt) + 0.2 * v;
                lastX = track.scrollLeft; lastT = now;
            });
            function glide() {
                if (Math.abs(v) < 0.02) return;
                track.scrollLeft += v * 16;
                v *= 0.93;
                raf = requestAnimationFrame(glide);
            }
            ['mouseup', 'mouseleave'].forEach(function (ev) {
                track.addEventListener(ev, function () {
                    if (performance.now() - lastT > 80) v = 0;
                    cancelAnimationFrame(raf);
                    raf = requestAnimationFrame(glide);
                });
            });
        }
    });
})();
