/** Keep Ask's scrolling transcript on the answer the reader chose, including during a live reply. */

/**
 * Connect the answer controls to the transcript in the floating Ask window.
 * Only the transcript scrolls. Keep each new answer readable from the start.
 * Readers can follow the live answer at its end and pause by scrolling up.
 * @param {Document} doc Map document with the Ask transcript and navigation controls.
 * @returns {{begin:(answer:HTMLElement)=>number, update:()=>void, resizeAnswer:()=>void, finish:()=>void, discard:()=>void,
 *   jumpToReference:(answerNumber:number,row:HTMLElement)=>void, captureReference:(button:HTMLButtonElement)=>()=>HTMLButtonElement|null,
 *   refresh:()=>void, destroy:()=>void}}
 *   Hooks for the panel's reply, footnotes and window lifecycle.
 */
export function initializeAskNavigation(doc) {
    const transcript = doc.querySelector("#ask-transcript");
    const index = doc.querySelector("#ask-index");
    const previous = doc.querySelector("#ask-prev");
    const next = doc.querySelector("#ask-next");
    const start = doc.querySelector("#ask-start");
    const end = doc.querySelector("#ask-end");
    const endLabel = doc.querySelector("#ask-end span");
    const edgeNav = doc.querySelector("#ask-edge-nav");
    const controls = [start, end, previous, next];
    const listeners = new AbortController();
    const options = {signal: listeners.signal};
    /** @type {HTMLElement[]} Assistant sections in conversation order, including any provisional reply. */
    const answers = [];
    let current = 0;
    let streaming = false;
    /** @type {"start"|"end"|"reading"} */
    let position = "end";
    let readingTop = 0;
    let lastScrollTop = 0;

    /**
     * Keep the selected answer's edge or reading offset in view after text, size or visibility changes.
     * Show only the jumps to content outside the transcript, plus the option to resume a paused live answer.
     * @param {HTMLElement} [reference] Cited row to reveal after the navigation controls take their space.
     * @returns {void}
     */
    function refresh(reference) {
        if (!answers.length) {
            index.textContent = "";
            edgeNav.hidden = true;
            return;
        }
        const focused = controls.find(button => button === doc.activeElement);
        const last = current === answers.length - 1;
        const live = streaming && last;
        const title = "Answer " + (current + 1) + " of " + answers.length;
        if (index.textContent !== title) index.textContent = title;
        previous.disabled = current === 0;
        next.disabled = last;
        const label = live ? "Follow live answer" : "Jump to end of answer";
        if (endLabel.textContent !== label) endLabel.textContent = label;
        if (!transcript.clientHeight) return;

        const viewTop = transcript.getBoundingClientRect().top;
        const answer = answers[current].getBoundingClientRect();
        const before = transcript.scrollTop;
        const paused = live && position === "reading";
        // Count the row's space when deciding whether the entire answer can fit without it.
        const fullHeight = transcript.clientHeight + edgeNav.offsetHeight;
        const fits = position === "reading"
            ? answer.top >= viewTop - 1 && answer.bottom <= viewTop + fullHeight + 1
            : answer.height <= fullHeight + 1;
        edgeNav.hidden = fits && !paused;
        const height = transcript.clientHeight;
        if (reference) {
            reference.scrollIntoView({block:"nearest", container:"nearest"});
            readingTop = answers[current].getBoundingClientRect().top - viewTop;
        } else {
            const offset = position === "end" ? answer.bottom - viewTop - height
                : answer.top - viewTop - (position === "reading" ? readingTop : 0);
            if (Math.abs(offset) > 0.5) transcript.scrollTop = before + offset;
        }
        lastScrollTop = transcript.scrollTop;
        // Native scrolling clamps short answers to the available space.
        const visibleTop = viewTop + lastScrollTop - before;
        const atBottom = answer.bottom <= visibleTop + height + 1;
        start.disabled = answer.top >= visibleTop - 1 && answer.top < visibleTop + height;
        end.disabled = atBottom && !paused;
        if (focused?.disabled) {
            const target = controls.find(button => !button.disabled);
            (target ?? transcript).focus({preventScroll: true});
        }
    }

    /**
     * Select the answer nearest the middle of the reading area on a manual scroll.
     * An explicit jump keeps its target even when several short answers fit in the same view.
     * @returns {void}
     */
    function readPosition() {
        const viewTop = transcript.getBoundingClientRect().top;
        const middle = viewTop + transcript.clientHeight / 2;
        const atBottom = transcript.scrollTop + transcript.clientHeight >= transcript.scrollHeight - 1;
        if (atBottom) current = answers.length - 1;
        else if (transcript.scrollTop <= 1) current = 0;
        else {
            let nearest = Infinity;
            for (const [i, answer] of answers.entries()) {
                const {top, bottom} = answer.getBoundingClientRect();
                const distance = Math.max(top - middle, middle - bottom, 0);
                if (distance < nearest) {
                    nearest = distance;
                    current = i;
                }
                if (bottom >= middle) break;
            }
        }
        position = atBottom ? "end" : "reading";
        readingTop = answers[current].getBoundingClientRect().top - viewTop;
    }

    /**
     * Honor a manual scroll even when the next chunk arrives before the browser delivers its scroll event.
     * @returns {void}
     */
    function update() {
        const {scrollTop, clientHeight, scrollHeight} = transcript;
        // A shorter preview or a taller window can move the bottom up to the reader.
        // Only scrolling down to that edge should start following the live answer.
        const clamped = scrollTop < lastScrollTop && scrollTop + clientHeight >= scrollHeight - 1;
        if (answers.length && scrollTop !== lastScrollTop && clientHeight && !clamped) readPosition();
        refresh();
    }

    /**
     * Align the selected answer without scrolling the map or its tool panel.
     * @param {number} destination Zero-based assistant answer index.
     * @param {"start"|"end"} edge Which edge to align with the transcript.
     * @returns {void}
     */
    function jump(destination, edge) {
        current = destination;
        position = edge;
        refresh();
    }

    previous.addEventListener("click", () => jump(current - 1, "start"), options);
    next.addEventListener("click", () => jump(current + 1, "start"), options);
    start.addEventListener("click", () => jump(current, "start"), options);
    end.addEventListener("click", () => jump(current, "end"), options);
    transcript.addEventListener("scroll", update, options);
    const Observer = doc.defaultView?.ResizeObserver;
    const observer = Observer && new Observer(() => refresh());
    observer?.observe(transcript);

    return {
        /** Show the opening of a new reply until the reader scrolls or chooses to follow it.
         * @param {HTMLElement} answer Section containing the reply and its eventual actions.
         * @returns {number} One-based answer number for the transcript and its reference actions.
         */
        begin(answer) {
            answers.push(answer);
            current = answers.length - 1;
            streaming = true;
            position = "start";
            refresh();
            return answers.length;
        },
        update,
        /** Remember the reference's position in its answer before leaving the conversation.
         * @param {HTMLButtonElement} button Citation or expanded result opening a dataset.
         * @returns {()=>HTMLButtonElement|null} Restore the reading position once visible and return the original focus target if retained.
         */
        captureReference(button) {
            const answer = answers.findIndex(section => section.contains(button));
            const offset = button.getBoundingClientRect().top - transcript.getBoundingClientRect().top;
            return () => {
                if (!transcript.contains(button)) return null;
                current = answer;
                position = "reading";
                readingTop = answers[current].getBoundingClientRect().top - button.getBoundingClientRect().top + offset;
                refresh();
                button.scrollIntoView({block:"nearest", container:"nearest"});
                return button;
            };
        },
        /** Keep the cited answer selected even when several replies share the viewport.
         * @param {number} answerNumber One-based number returned by begin.
         * @param {HTMLElement} row Verified reference below this answer.
         * @returns {void}
         */
        jumpToReference(answerNumber, row) {
            current = answerNumber - 1;
            position = "reading";
            refresh(row);
        },
        /** Keep the reader beside the disclosure when an answer grows or shrinks.
         * @returns {void}
         */
        resizeAnswer() {
            if (transcript.clientHeight && answers.length) readPosition();
            refresh();
        },
        /** Include the final recommendation buttons in the completed answer. @returns {void} */
        finish() {
            streaming = false;
            update();
        },
        /** Forget the discarded reply while retaining an earlier answer being read. @returns {void} */
        discard() {
            answers.pop();
            streaming = false;
            if (current >= answers.length) {
                current = Math.max(0, answers.length - 1);
                position = "end";
            }
            refresh();
        },
        refresh,
        /** Stop observing the window and release conversation elements on map disposal. @returns {void} */
        destroy() {
            listeners.abort();
            observer?.disconnect();
            answers.length = 0;
        },
    };
}
