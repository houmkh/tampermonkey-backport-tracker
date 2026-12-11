// ==UserScript==
// @name         Backport Tracker
// @namespace    http://tampermonkey.net/
// @version      3.3
// @description  Track backport PR status; detect label/PR gaps; copy unmerged
// @author       Stella
// @match        https://github.com/*/*/pull/*
// @connect      github.com
// @run-at       document-end
// @updateURL    https://raw.githubusercontent.com/richard-yang-kong/tampermonkey-backport-tracker/master/backport-tracker.user.js
// @downloadURL  https://raw.githubusercontent.com/richard-yang-kong/tampermonkey-backport-tracker/master/backport-tracker.user.js
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @icon         https://raw.githubusercontent.com/primer/octicons/main/icons/git-pull-request-24.svg
// ==/UserScript==

GM_registerMenuCommand('Set GitHub PAT for CI restart', () => {
    const pat = prompt('Enter GitHub PAT (actions:write scope):');
    if (pat) GM_setValue('github_pat', pat);
});

(function () {
    'use strict';

    // backportData entries:
    //   { branch, hasLabel, hasPR, id, url, state, merged, closed, ciStatus, tooltip, jumpUrl, missing }
    let backportData = [];
    let lastUrl = "";
    let lastPrState = "";
    let lastPrContext = null;
    let isScanning = false;
    let initRetryTimer = null;
    let needsSectionRestore = false;
    let hovercardFetched = false; // reset on URL change; prevents repeated failing requests
    let lastScanSettled = false;
    // Kept after React detaches it so we can re-insert the already-rendered
    // panel without rebuilding it or waiting for an in-flight scan.
    let mountedSection = null;
    const PREFIX = "[Backport Tracker]";
    const DEBUG = false;
    const FAILED_CHECK_STATES = ['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED'];
    const RUNNING_POLL_MS = 60000;

    // GitHub's PR "Overview" view (the default since late 2026) renders a
    // different React tree: no `[data-testid="markdown-body"]`, no state-badge,
    // and hashed CSS-module classes (e.g. `baseBranchGroup__CJSpgC`), so those
    // are matched by prefix. `?overview=false` still serves the classic view.
    const COMMENT_BODY_SEL = '.comment-body, [data-testid="markdown-body"], .markdown-body';
    const FIRST_COMMENT_SEL = '.comment-body, [data-testid="markdown-body"], section[aria-label="Description"] .markdown-body';
    const STATE_BADGE_SEL = '#partial-discussion-header .State, .gh-header-meta [data-testid="state-badge"], [data-testid="state-badge"], [class*="prc-PageHeader-PageHeader"] [class*="prc-StateLabel-StateLabel"]';

    // Remote PR pages are always parsed in the classic view, which carries
    // the review-status tooltips and branch refs the parsers rely on.
    function classicPullUrl(prUrl) {
        return `${prUrl}?overview=false`;
    }

    // =====================================================================
    // Icons
    // =====================================================================
    const OCTICONS = {
        check:  `<svg class="octicon color-fg-success" viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><path d="M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.751.751 0 0 1 .018-1.042.751.751 0 0 1 1.042-.018L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0Z"/></svg>`,
        x:      `<svg class="octicon color-fg-danger"  viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><path d="M3.72 3.72a.75.75 0 0 1 1.06 0L8 6.94l3.22-3.22a.751.751 0 0 1 1.042.018.751.751 0 0 1 .018 1.042L9.06 8l3.22 3.22a.751.751 0 0 1-.018 1.042.751.751 0 0 1-1.042.018L8 9.06l-3.22 3.22a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L6.94 8 3.72 4.78a.75.75 0 0 1 0-1.06Z"/></svg>`,
        dot:    `<svg class="octicon color-fg-attention" viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><path d="M8 4a4 4 0 1 1 0 8 4 4 0 0 1 0-8Z"/></svg>`,
        shield: `<svg class="octicon color-fg-attention" viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><path d="M7.467.133a1.748 1.748 0 0 1 1.066 0l5.25 1.68A1.75 1.75 0 0 1 15 3.48V7c0 1.566-.32 3.13-.935 4.423-.49 1.03-1.151 1.888-1.858 2.534l-.006.006-.007.005a10.339 10.339 0 0 1-4.201 2.031l-.002.001a.752.752 0 0 1-.38 0l-.002-.001a10.339 10.339 0 0 1-4.201-2.03l-.007-.005-.006-.006c-.707-.646-1.368-1.503-1.858-2.534C.32 10.13 0 8.566 0 7V3.48c0-.712.428-1.353 1.083-1.566L6.333.234ZM8.457 1.61 3.207 3.29a.25.25 0 0 0-.154.226V7c0 1.189.24 2.453.758 3.543.376.792.903 1.488 1.516 2.048a9.138 9.138 0 0 0 2.673 1.583 9.138 9.138 0 0 0 2.673-1.583c.613-.56 1.14-1.256 1.516-2.048.518-1.09.758-2.354.758-3.543V3.516a.25.25 0 0 0-.154-.226L8.457 1.61Z"/></svg>`,
        sync:   `<svg class="octicon octicon-sync" viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><path d="M1.705 8.005a.75.75 0 0 1 .834.656 5.5 5.5 0 0 0 9.592 2.97l-1.204-1.204a.25.25 0 0 1 .177-.427h3.646a.25.25 0 0 1 .25.25v3.646a.25.25 0 0 1-.427.177l-1.38-1.38A7.002 7.002 0 0 1 1.05 8.84a.75.75 0 0 1 .656-.834ZM8 2.5a5.487 5.487 0 0 0-4.131 1.869l1.204 1.204A.25.25 0 0 1 4.896 6H1.25A.25.25 0 0 1 1 5.75V2.104a.25.25 0 0 1 .427-.177l1.38 1.38A7.002 7.002 0 0 1 14.95 7.16a.75.75 0 0 1-1.49.178A5.5 5.5 0 0 0 8 2.5Z"/></svg>`,
        alert:  `<svg class="octicon color-fg-danger" viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><path d="M6.457 1.047c.659-1.232 2.427-1.232 3.086 0l6.03 11.27c.625 1.17-.221 2.583-1.543 2.583H1.97c-1.322 0-2.168-1.413-1.543-2.583l6.03-11.27zM8 5c-.552 0-1 .448-1 1v2c0 .552.448 1 1 1s1-.448 1-1V6c0-.552-.448-1-1-1zm1 6a1 1 0 1 0-2 0 1 1 0 0 0 2 0z"/></svg>`,
        branch: `<svg aria-hidden="true" height="16" viewBox="0 0 16 16" width="16" fill="currentColor"><path d="M5 3.25a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0Zm0 2.122a2.25 2.25 0 1 0-1.5 0v.878A2.25 2.25 0 0 0 5.75 8.5h1.5v2.128a2.251 2.251 0 1 0 1.5 0V8.5h1.5a2.25 2.25 0 0 0 2.25-2.25v-.878a2.25 2.25 0 1 0-1.5 0v.878a.75.75 0 0 1-.75.75h-4.5A.75.75 0 0 1 5 6.25v-.878Zm3.75 7.378a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0Zm3-8.25a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0Z"/></svg>`,
    };

    // =====================================================================
    // Utilities
    // =====================================================================
    function parseGithubUrl(url) {
        try {
            const u = new URL(url);
            const parts = u.pathname.split('/').filter(Boolean);
            if (parts.length >= 4 && parts[2] === 'pull') {
                return { repo: `${parts[0]}/${parts[1]}`, prNumber: parts[3] };
            }
        } catch (e) {}
        return null;
    }

    function buildPullUrl(repo, prNumber) {
        return `https://github.com/${repo}/pull/${prNumber}`;
    }

    // A hung request would leave isScanning true forever, which also blocks
    // re-injecting the panel after React re-renders the sidebar.
    const FETCH_TIMEOUT_MS = 15000;
    function fetchWithTimeout(url, options = {}) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
        return fetch(url, { ...options, signal: ctrl.signal }).finally(() => clearTimeout(timer));
    }

    function hasBackportToken(value) {
        return /\bbackport\b/i.test(value || '');
    }

    function isBackportBaseBranch(branchName) {
        return /^next\//i.test(branchName || '') || /^ai-master$/i.test(branchName || '');
    }

    // GitHub's React PR pages no longer render base/head refs into the HTML.
    // They live in react-app.embeddedData as base64-encoded channel strings:
    //   "baseRefChannel":"eyJjIjoicmVwbzoxMjM6YnJhbmNoOnJlbGVhc2UvMy45LngiLCJ0IjoxfQ=="
    // which decodes to {"c":"repo:123:branch:release/3.9.x","t":...}.
    function findBranchInReactChannels(rootDoc, channelName) {
        for (const script of rootDoc.querySelectorAll('script[data-target="react-app.embeddedData"]')) {
            if (!script.textContent.includes(channelName)) continue;
            try {
                const data = JSON.parse(script.textContent);
                let found = null;
                (function search(obj) {
                    if (found || !obj || typeof obj !== 'object') return;
                    if (typeof obj[channelName] === 'string' && obj[channelName]) {
                        try {
                            const decoded = JSON.parse(atob(obj[channelName]));
                            const m = typeof decoded.c === 'string' && decoded.c.match(/branch:(.+)$/);
                            if (m) found = m[1];
                        } catch (_) {}
                        return;
                    }
                    for (const key in obj) {
                        if (Object.prototype.hasOwnProperty.call(obj, key)) search(obj[key]);
                    }
                })(data);
                if (found) return found;
            } catch (_) {}
        }

        return null;
    }

    function findBranchNameInJsonScripts(rootDoc, fieldName) {
        for (const script of rootDoc.querySelectorAll('script[type="application/json"]')) {
            if (!script.textContent.includes(fieldName)) continue;
            try {
                const data = JSON.parse(script.textContent);
                let found = null;
                (function search(obj) {
                    if (found || !obj || typeof obj !== 'object') return;
                    if (typeof obj[fieldName] === 'string' && obj[fieldName]) { found = obj[fieldName]; return; }
                    for (const key in obj) {
                        if (Object.prototype.hasOwnProperty.call(obj, key)) search(obj[key]);
                    }
                })(data);
                if (found) return found;
            } catch (_) {}
        }

        return null;
    }

    function findBaseBranchInJsonScripts(rootDoc) {
        return findBranchNameInJsonScripts(rootDoc, 'baseRefName');
    }

    function findHeadBranchInJsonScripts(rootDoc) {
        return findBranchNameInJsonScripts(rootDoc, 'headRefName');
    }

    // React PR pages embed the PR under payload.pullRequestsLayoutRoute.pullRequest
    // with title/baseBranch/headBranch/state as plain fields.
    // prNumber may be null to accept any pullRequest object (single-PR pages).
    function findReactPullRequest(rootDoc, prNumber) {
        for (const script of rootDoc.querySelectorAll('script[type="application/json"]')) {
            const text = script.textContent;
            if (!text.includes('pullRequest') && !text.includes('baseBranch')) continue;
            try {
                const data = JSON.parse(text);
                let found = null;
                (function search(obj) {
                    if (found || !obj || typeof obj !== 'object') return;
                    const pr = obj.pullRequest;
                    if (pr && (typeof pr.title === 'string' || typeof pr.baseBranch === 'string')
                        && (prNumber === null || String(pr.number) === String(prNumber))) {
                        found = pr;
                        return;
                    }
                    for (const key in obj) {
                        if (Object.prototype.hasOwnProperty.call(obj, key) && typeof obj[key] === 'object') search(obj[key]);
                    }
                })(data);
                if (found) return found;
            } catch (_) {}
        }

        return null;
    }

    function findPrStateInJsonScripts(rootDoc, prNumber) {
        for (const script of rootDoc.querySelectorAll('script[type="application/json"]')) {
            if (!script.textContent.includes(prNumber)) continue;
            try {
                const data = JSON.parse(script.textContent);
                let found = null;
                (function search(obj) {
                    if (found || !obj || typeof obj !== 'object') return;
                    if (obj.pullRequest && String(obj.pullRequest.number) === String(prNumber) && obj.pullRequest.state) {
                        found = obj.pullRequest.state.toUpperCase();
                        return;
                    }
                    if (String(obj.number) === String(prNumber) && obj.state && typeof obj.state === 'string') {
                        if (obj.url && obj.url.includes(`/pull/${prNumber}`)) {
                            found = obj.state.toUpperCase();
                        }
                    }
                    for (const key in obj) {
                        if (Object.prototype.hasOwnProperty.call(obj, key) && typeof obj[key] === 'object') search(obj[key]);
                    }
                })(data);
                if (found) return found;
            } catch (_) {}
        }

        // React payload stores the state as a plain word (OPEN/MERGED/CLOSED)
        // or a display-style enum (e.g. REPO_PULL_REQUEST_STATE_OPEN).
        const reactPr = findReactPullRequest(rootDoc, prNumber);
        if (reactPr && typeof reactPr.state === 'string') {
            const m = reactPr.state.match(/(?:^|_)(OPEN|MERGED|CLOSED)$/);
            if (m) return m[1];
        }

        return null;
    }

    function findPrTitleInJsonScripts(rootDoc, prNumber) {
        for (const script of rootDoc.querySelectorAll('script[type="application/json"]')) {
            if (!script.textContent.includes(prNumber) || !script.textContent.includes('title')) continue;
            try {
                const data = JSON.parse(script.textContent);
                let found = null;
                (function search(obj) {
                    if (found || !obj || typeof obj !== 'object') return;
                    if (obj.pullRequest && String(obj.pullRequest.number) === String(prNumber) && typeof obj.pullRequest.title === 'string') {
                        found = obj.pullRequest.title.trim();
                        return;
                    }
                    if (String(obj.number) === String(prNumber) && typeof obj.title === 'string') {
                        if (obj.url && obj.url.includes(`/pull/${prNumber}`)) {
                            found = obj.title.trim();
                            return;
                        }
                    }
                    for (const key in obj) {
                        if (Object.prototype.hasOwnProperty.call(obj, key)) search(obj[key]);
                    }
                })(data);
                if (found) return found;
            } catch (_) {}
        }

        const reactPr = findReactPullRequest(rootDoc, prNumber);
        if (reactPr && typeof reactPr.title === 'string') return reactPr.title.trim();

        return null;
    }

    function findPrBranchInDoc(rootDoc, type) {
        const selector = type === 'base'
            ? '[data-testid="base-ref-name"], .base-ref, .commit-ref[title^="Base:"], .commit-ref[data-ref-type="base"], [class*="baseBranchGroup"] a[href*="/tree/"]'
            : '[data-testid="head-ref-name"], .head-ref, .commit-ref[title^="Head:"], .commit-ref[title^="Compare:"], .commit-ref[data-ref-type="head"], [class*="headBranchGroup"] a[href*="/tree/"]';
        let branchEl = rootDoc.querySelector(selector);
        if (!branchEl) {
            const refs = rootDoc.querySelectorAll('.commit-ref');
            if (refs.length >= 2) branchEl = refs[type === 'base' ? 0 : 1];
        }

        if (branchEl) {
            return branchEl.textContent.trim().replace(/^(?:Base|Head|Compare):\s*/i, '');
        }

        const fromJson = type === 'base' ? findBaseBranchInJsonScripts(rootDoc) : findHeadBranchInJsonScripts(rootDoc);
        if (fromJson) return fromJson;

        // React PR pages: refs live in the embedded pullRequest object, with
        // base64 channel blobs as a further fallback.
        const reactPr = findReactPullRequest(rootDoc, null);
        if (reactPr) {
            const v = type === 'base' ? reactPr.baseBranch : reactPr.headBranch;
            if (typeof v === 'string' && v) return v;
        }

        return findBranchInReactChannels(rootDoc, type === 'base' ? 'baseRefChannel' : 'headRefChannel');
    }

    function findPrTitleInDoc(rootDoc, prNumber) {
        const titleEl = rootDoc.querySelector('.js-issue-title, [data-testid="issue-title"], .markdown-title');
        if (titleEl) {
            const title = titleEl.textContent.trim();
            if (title) return title;
        }

        return findPrTitleInJsonScripts(rootDoc, prNumber);
    }

    function isBackportPrCandidate(identity) {
        return hasBackportToken(identity?.title)
            || hasBackportToken(identity?.headBranch)
            || isBackportBaseBranch(identity?.baseBranch);
    }

    function getOpenPrStatusLabel(ciStatus) {
        if (ciStatus === 'test_fail') return 'FAIL';
        if (ciStatus === 'pending') return 'RUNNING';
        if (ciStatus === 'ma_pending') return 'WAITING MA';
        if (ciStatus === 'success') return 'PASS';
        if (ciStatus === 'error') return 'ERROR';
        if (ciStatus === 'fetching') return 'LOADING';
        return (ciStatus || 'PENDING').toUpperCase().replace(/_/g, ' ');
    }

    function getOpenPrStatusIcon(ciStatus) {
        if (ciStatus === 'fetching') return OCTICONS.sync.replace('octicon-sync', 'octicon-sync anim-rotate');
        if (ciStatus === 'test_fail') return OCTICONS.x;
        if (ciStatus === 'ma_pending') return OCTICONS.shield;
        if (ciStatus === 'success') return OCTICONS.check;
        if (ciStatus === 'error') return OCTICONS.alert;
        return OCTICONS.dot;
    }

    function getOpenPrStatusBadgeStyle(ciStatus) {
        const base = 'padding:1px 6px;border-radius:2em;font-size:0.85em;white-space:nowrap;';
        if (ciStatus === 'test_fail' || ciStatus === 'error') {
            return `${base}color:var(--color-danger-fg);border:1px solid var(--color-danger-emphasis);background:var(--color-danger-subtle);`;
        }
        if (ciStatus === 'ma_pending' || ciStatus === 'pending') {
            return `${base}color:var(--color-attention-fg);border:1px solid var(--color-attention-emphasis);background:var(--color-attention-subtle);`;
        }
        if (ciStatus === 'success') {
            return `${base}color:var(--color-success-fg);border:1px solid var(--color-success-emphasis);background:var(--color-success-subtle);`;
        }
        return `${base}color:var(--color-fg-muted);border:1px solid var(--color-border-default);background:var(--color-canvas-subtle);`;
    }

    function getPrContext() {
        const currentPr = parseGithubUrl(window.location.href);

        // Scope DOM lookups to the PR header to avoid matching branch refs that
        // appear in timeline events, linked backport PRs, or bot comments.
        const headerContainer = document.querySelector(
            '#partial-discussion-header, .gh-header-meta, ' +
            '[data-testid="pr-header"], [data-testid="base-head-compare"], ' +
            '.js-pull-request-ref-info, [class*="prc-PageHeader-PageHeader"]'
        );
        const scope = headerContainer || document;

        let baseBranchEl = scope.querySelector(
            '[data-testid="base-ref-name"], ' +
            '.base-ref, ' +
            '.commit-ref[title^="Base:"], ' +
            '.commit-ref[data-ref-type="base"], ' +
            '[class*="baseBranchGroup"] a[href*="/tree/"]'
        );
        if (!baseBranchEl) {
            // Fallback: GitHub renders base FIRST, head SECOND in the PR header.
            // Only use refs[0] once BOTH refs are present.
            const refs = scope.querySelectorAll('.commit-ref');
            if (refs.length >= 2) baseBranchEl = refs[0];
        }

        let branchName = baseBranchEl
            ? baseBranchEl.textContent.trim().replace(/^Base:\s*/i, '')
            : null;

        // Final fallback: GitHub embeds PR data as JSON in <script type="application/json">.
        // This is the most reliable source when the React UI changes break CSS selectors.
        if (!branchName) {
            for (const script of document.querySelectorAll('script[type="application/json"]')) {
                if (!script.textContent.includes('baseRefName')) continue;
                try {
                    const data = JSON.parse(script.textContent);
                    let found = null;
                    (function search(obj) {
                        if (found || !obj || typeof obj !== 'object') return;
                        if (typeof obj.baseRefName === 'string' && obj.baseRefName) { found = obj.baseRefName; return; }
                        for (const k in obj) {
                            if (Object.prototype.hasOwnProperty.call(obj, k)) search(obj[k]);
                        }
                    })(data);
                    if (found) { branchName = found; break; }
                } catch (_) {}
            }
        }

        // React PR pages (including the new Overview view) often render no
        // .commit-ref and use pullRequest.baseBranch instead of baseRefName.
        // Read the embedded payload before giving up and falling back to the
        // hovercard request.
        if (!branchName) {
            const reactPr = findReactPullRequest(document, currentPr ? currentPr.prNumber : null);
            if (reactPr && typeof reactPr.baseBranch === 'string' && reactPr.baseBranch) {
                branchName = reactPr.baseBranch;
            }
        }

        if (!branchName) {
            branchName = findPrBranchInDoc(document, 'base');
        }

        if (!branchName) return null;

        const headBranch = findPrBranchInDoc(document, 'head');
        const title = currentPr ? findPrTitleInDoc(document, currentPr.prNumber) : null;
        const isBackport = isBackportPrCandidate({ title, headBranch, baseBranch: branchName });

        if (DEBUG) console.log(`${PREFIX} getPrContext: base="${branchName}" head="${headBranch}" titleHasBackport=${hasBackportToken(title)} headHasBackport=${hasBackportToken(headBranch)} baseIsBackportTarget=${isBackportBaseBranch(branchName)} → isBackport=${isBackport}`);

        return { isBackport, baseBranch: branchName };
    }

    // =====================================================================
    // Hovercard fallback for getPrContext().
    // GitHub's new React UI no longer embeds baseRefName in JSON script tags
    // or uses the old CSS selectors.  The hovercard endpoint always returns
    // a small HTML snippet that contains "{head} into {base}" branch text,
    // which we can parse reliably regardless of UI version.
    // =====================================================================
    async function getPrContextFromHovercard(repo, prNumber) {
        try {
            const resp = await fetchWithTimeout(
                `https://github.com/${repo}/pull/${prNumber}/hovercard`,
                { headers: { 'X-Requested-With': 'XMLHttpRequest' } }
            );
            if (!resp.ok) return null;
            const html = await resp.text();
            const doc = new DOMParser().parseFromString(html, 'text/html');

            // GitHub hovercards use <bdi> for branch names: "{head} into {base}"
            const bdis = doc.querySelectorAll('bdi');
            let headBranch = bdis.length >= 1 ? bdis[0].textContent.trim() : null;
            let baseBranch = bdis.length >= 2 ? bdis[1].textContent.trim() : null;

            // Plain-text fallback: match " into branch-name"
            if (!headBranch || !baseBranch) {
                const m = doc.body.textContent.match(/\b([\w.\-\/]+)\s+into\s+([\w.\-\/]+)/);
                if (m) {
                    if (!headBranch) headBranch = m[1];
                    if (!baseBranch) baseBranch = m[2];
                }
            }

            // Older hovercard format uses .commit-ref elements
            if (!headBranch || !baseBranch) {
                const refs = doc.querySelectorAll('.commit-ref');
                if (refs.length >= 2) {
                    if (!baseBranch) baseBranch = refs[0].textContent.trim().replace(/^Base:\s*/i, '');
                    if (!headBranch) headBranch = refs[1].textContent.trim().replace(/^(?:Head|Compare):\s*/i, '');
                }
            }

            if (!baseBranch) return null;

            // .commit-ref text is rendered as "owner:branch"; git refs cannot
            // contain ':', so drop the owner prefix before matching targets.
            const stripOwner = ref => (ref || '').trim().replace(/^[^:\s\/]+:/, '');
            baseBranch = stripOwner(baseBranch);
            headBranch = stripOwner(headBranch);

            const title = findPrTitleInDoc(document, prNumber);
            const isBackport = isBackportPrCandidate({ title, headBranch, baseBranch });

            if (DEBUG) console.log(`${PREFIX} getPrContext (hovercard): base="${baseBranch}" head="${headBranch}" titleHasBackport=${hasBackportToken(title)} headHasBackport=${hasBackportToken(headBranch)} baseIsBackportTarget=${isBackportBaseBranch(baseBranch)} → isBackport=${isBackport}`);
            return { isBackport, baseBranch };
        } catch (_) {
            return null;
        }
    }

    // Recursively scan a status-check object for any GitHub Actions run ID,
    // regardless of which field it's nested under (targetUrl, detailsUrl, a
    // nested workflow-run object, ...) — GitHub's internal payload shape has
    // shifted across UI versions, so a single fixed field name is not reliable.
    function findWorkflowRunIdsInValue(value, seen = new Set()) {
        const found = [];
        if (typeof value === 'string') {
            const m = value.match(/\/actions\/runs\/(\d+)/);
            if (m) found.push(m[1]);
        } else if (value && typeof value === 'object') {
            if (seen.has(value)) return found;
            seen.add(value);
            for (const key in value) {
                if (Object.prototype.hasOwnProperty.call(value, key)) {
                    found.push(...findWorkflowRunIdsInValue(value[key], seen));
                }
            }
        }
        return found;
    }

    // Collect the reviewers whose current review state is "approved".
    //
    // The sidebar renders one tooltip per reviewer holding that reviewer's
    // latest state, so it already collapses repeat reviews and drops approvals
    // that were dismissed or replaced by a plain comment. Counting the timeline
    // instead would over-report: a reviewer who approves twice appears twice,
    // and a dismissed approval still shows up there.
    function findApproversInDoc(rootDoc) {
        const approvers = new Map();
        for (const tip of rootDoc.querySelectorAll('tool-tip[for^="review-status-"]')) {
            const text = (tip.textContent || '').trim();
            if (!/approved these changes/i.test(text)) continue;
            const reviewer = tip.getAttribute('for').replace(/^review-status-/, '');
            const name = text.replace(/\s*approved these changes\s*$/i, '').trim();
            approvers.set(reviewer, name || reviewer);
        }
        // Overview view: one row per reviewer, with a Primer tooltip span.
        for (const row of rootDoc.querySelectorAll('section[aria-label="Reviewers"] li')) {
            const tip = row.querySelector('[class*="prc-TooltipV2-Tooltip"]');
            const text = (tip?.textContent || '').trim();
            if (!/approved these changes/i.test(text)) continue;
            const name = text.replace(/\s*approved these changes\s*$/i, '').trim();
            const reviewer = row.querySelector('a[href^="/"]')?.getAttribute('href').replace(/^\//, '') || name;
            approvers.set(reviewer, name || reviewer);
        }
        return [...approvers.values()];
    }

    // Used when the PR does not tell us how many approvals it needs.
    const DEFAULT_REQUIRED_APPROVALS = 2;

    // GitHub states the requirement as "At least 2 approving reviews are
    // required by reviewers with write access" in the merge box's "Review
    // required" item, and as "At least 1 approving review is required to merge
    // this pull request" under the sidebar reviewers.
    const REQUIRED_APPROVALS_TEXT = /at least (\d+) approving reviews? (?:is|are) required/i;

    // Look for the requirement in a JSON payload: either the sentence above
    // inside some string, or a numeric field such as requiredApprovingReviewCount.
    function findRequiredApprovalsInValue(value) {
        let found = null;
        (function search(obj) {
            if (found !== null || !obj || typeof obj !== 'object') return;
            for (const key in obj) {
                if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
                const v = obj[key];
                if (typeof v === 'string') {
                    const m = v.match(REQUIRED_APPROVALS_TEXT);
                    if (m) { found = Number(m[1]); return; }
                } else if (Number.isInteger(v) && v >= 0 && /required/i.test(key) && /approv|review/i.test(key)) {
                    found = v;
                    return;
                }
            }
            for (const key in obj) {
                if (Object.prototype.hasOwnProperty.call(obj, key)) search(obj[key]);
            }
        })(value);
        return found;
    }

    function findRequiredApprovalsInDoc(rootDoc) {
        const m = (rootDoc.body ? rootDoc.body.textContent : '').match(REQUIRED_APPROVALS_TEXT);
        if (m) return Number(m[1]);

        for (const script of rootDoc.querySelectorAll('script[type="application/json"]')) {
            if (!/required/i.test(script.textContent)) continue;
            try {
                const found = findRequiredApprovalsInValue(JSON.parse(script.textContent));
                if (found !== null) return found;
            } catch (_) {}
        }
        return null;
    }

    // =====================================================================
    // Fetch PR state + CI status (unchanged from original)
    // =====================================================================
    async function getPrStatus(repo, prNumber) {
        const prUrl = `https://github.com/${repo}/pull/${prNumber}`;
        const isCurrentPage = window.location.pathname.endsWith(`/${repo}/pull/${prNumber}`);

        let doc = document;
        if (!isCurrentPage) {
            try {
                const resp = await fetchWithTimeout(classicPullUrl(prUrl), { headers: { "Accept": "text/html" } });
                if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                const html = await resp.text();
                doc = new DOMParser().parseFromString(html, 'text/html');
            } catch (e) {
                return {
                    state: 'ERROR', ciStatus: 'error', tooltip: `Fetch failed: ${e.message}`, jumpUrl: prUrl,
                    title: null, baseBranch: null, headBranch: null, isBackportPr: false,
                };
            }
        }

        let state = null;
        const title = findPrTitleInDoc(doc, prNumber);
        const baseBranch = findPrBranchInDoc(doc, 'base');
        const headBranch = findPrBranchInDoc(doc, 'head');

        // Extract base branch from the same HTML we already have — no extra fetch needed.
        // Used by callers checking backport PR targets.
        // Priority: DOM element → JSON script data (handles React-fetched HTML where elements may be absent)
        const headerBadge = isCurrentPage
            ? document.querySelector(STATE_BADGE_SEL)
            : doc.querySelector('#partial-discussion-header .State, .gh-header-meta [data-testid="state-badge"]');
        if (headerBadge) {
            const text = headerBadge.textContent.toLowerCase();
            if (text.includes('merged')) state = 'MERGED';
            else if (text.includes('closed')) state = 'CLOSED';
            else if (text.includes('open')) state = 'OPEN';
        }

        if (!state) {
            state = findPrStateInJsonScripts(doc, prNumber);
        }

        if (!state && !isCurrentPage) {
            try {
                const resp = await fetchWithTimeout(`${prUrl}/hovercard`, { headers: { "X-Requested-With": "XMLHttpRequest" } });
                if (resp.ok) {
                    const hcHtml = await resp.text();
                    if (/Status:\s*Merged|State--merged|octicon-git-merge/i.test(hcHtml)) state = 'MERGED';
                    else if (/Status:\s*Closed|State--closed|octicon-issue-closed/i.test(hcHtml)) state = 'CLOSED';
                    else state = 'OPEN';
                }
            } catch (e) {}
        }

        if (!state) state = 'OPEN';

        let result = {
            state,
            merged: state === 'MERGED',
            closed: state === 'CLOSED',
            ciStatus: state === 'MERGED' ? 'success' : (state === 'CLOSED' ? 'closed' : 'pending'),
            jumpUrl: prUrl,
            tooltip: state.charAt(0) + state.slice(1).toLowerCase(),
            title,
            baseBranch,
            headBranch,
            approvers: findApproversInDoc(doc),
            requiredApprovals: findRequiredApprovalsInDoc(doc),
            isBackportPr: isBackportPrCandidate({ title, baseBranch, headBranch }),
        };

        if (state !== 'OPEN') {
            if (result.requiredApprovals === null) result.requiredApprovals = DEFAULT_REQUIRED_APPROVALS;
            return result;
        }

        const clientVersionMeta = doc.querySelector('meta[name="expected-client-version"]');
        const clientVersion = clientVersionMeta ? clientVersionMeta.content : "";
        const fetchHeaders = {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "github-is-react": "true",
            "github-verified-fetch": "true",
            "X-Requested-With": "XMLHttpRequest",
        };
        if (clientVersion) fetchHeaders["x-github-client-version"] = clientVersion;

        // A fetched PR page does not include the merge box, which GitHub
        // loads separately, so ask for its data when the page had no answer.
        // Runs alongside the status-checks request below.
        const requiredApprovalsPromise = result.requiredApprovals !== null
            ? Promise.resolve(result.requiredApprovals)
            : fetch(`${prUrl}/page_data/merge_box`, { headers: fetchHeaders })
                .then(resp => (resp.ok ? resp.json() : null))
                .then(data => (data ? findRequiredApprovalsInValue(data) : null))
                .catch(() => null);

        try {
            const apiResp = await fetchWithTimeout(`${prUrl}/page_data/status_checks`, { headers: fetchHeaders });
            if (!apiResp.ok) throw new Error(`HTTP ${apiResp.status}`);

            const jsonData = await apiResp.json();
            let foundChecks = [];
            let workflowRunIds = new Set();
            let failedWorkflowRunIds = new Set();

            if (jsonData && Array.isArray(jsonData.statusChecks)) {
                jsonData.statusChecks.forEach(check => {
                    const st = check.conclusion || check.state || "";
                    if (check.displayName && st) {
                        foundChecks.push({ name: check.displayName.toLowerCase(), displayName: check.displayName, state: st.toUpperCase(), url: check.targetUrl || null });
                        // Run IDs can show up under different field names across GitHub UI
                        // versions (targetUrl, detailsUrl, nested workflow-run objects, ...),
                        // so scan every string in the check rather than one fixed field.
                        const isFailedCheck = FAILED_CHECK_STATES.includes(st.toUpperCase());
                        for (const runId of findWorkflowRunIdsInValue(check)) {
                            workflowRunIds.add(runId);
                            if (isFailedCheck) failedWorkflowRunIds.add(runId);
                        }
                    }
                });
            }

            result.workflowRunIds = [...workflowRunIds];
            result.failedWorkflowRunIds = [...failedWorkflowRunIds];
            result.failedChecks = [];
            result.runningChecks = [];

            if (foundChecks.length > 0) {
                let run = 0, fail = 0, pass = 0;
                let hasManagerCheck = false;
                let hasApprovedManagerCheck = false;
                let hasPendingManagerCheck = false;
                let testAttentionUrl = null, mgrJumpUrl = null;
                foundChecks.forEach(c => {
                    const isMgr = c.name.includes("manager approval");
                    const isPass = ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.state);
                    const isFail = FAILED_CHECK_STATES.includes(c.state);
                    if (isMgr) {
                        hasManagerCheck = true;
                        mgrJumpUrl = c.url || mgrJumpUrl;
                        if (isPass) hasApprovedManagerCheck = true;
                        else hasPendingManagerCheck = true;
                    } else {
                        const listed = {
                            name: c.displayName,
                            state: c.state,
                            url: c.url && c.url.startsWith('/') ? `https://github.com${c.url}` : c.url,
                        };
                        if (isFail) {
                            fail++;
                            result.failedChecks.push(listed);
                            if (!testAttentionUrl && c.url) testAttentionUrl = c.url;
                        } else if (isPass) {
                            pass++;
                        } else {
                            run++;
                            result.runningChecks.push(listed);
                            if (!testAttentionUrl && c.url) testAttentionUrl = c.url;
                        }
                    }
                });

                const managerApproved = hasManagerCheck && hasApprovedManagerCheck && !hasPendingManagerCheck;
                const managerStatus = !hasManagerCheck ? 'Not required' : (managerApproved ? 'Approved' : 'Waiting MA');

                // Running jobs outrank failed ones: while any job is still queued
                // or in progress the result is not final, and GitHub refuses to
                // rerun a run that has not completed.
                if (run > 0) result.ciStatus = 'pending';
                else if (fail > 0) result.ciStatus = 'test_fail';
                else if (hasManagerCheck && !managerApproved) result.ciStatus = 'ma_pending';
                else result.ciStatus = 'success';

                if (testAttentionUrl && testAttentionUrl.startsWith('/')) testAttentionUrl = `https://github.com${testAttentionUrl}`;
                if (mgrJumpUrl && mgrJumpUrl.startsWith('/')) mgrJumpUrl = `https://github.com${mgrJumpUrl}`;

                if (result.ciStatus === 'test_fail' || result.ciStatus === 'pending') {
                    result.jumpUrl = testAttentionUrl || prUrl;
                } else if (result.ciStatus === 'ma_pending') {
                    result.jumpUrl = mgrJumpUrl || prUrl;
                } else {
                    result.jumpUrl = prUrl;
                }

                result.tooltip = `${getOpenPrStatusLabel(result.ciStatus)}\nJobs: ${pass} passed, ${fail} failed, ${run} running\nManager: ${managerStatus}`;
            } else {
                result.ciStatus = 'error';
                result.tooltip = "No CI reported yet (Branch not deployed or Draft).";
            }
        } catch (e) {
            result.ciStatus = 'error';
            result.tooltip = `Failed to fetch CI: ${e.message}`;
        }

        const requiredApprovals = await requiredApprovalsPromise;
        result.requiredApprovals = requiredApprovals !== null ? requiredApprovals : DEFAULT_REQUIRED_APPROVALS;

        return result;
    }

    // =====================================================================
    // NEW: Parse backport labels from the PR sidebar
    // Matches: backport/3.9.x  backport-4.0  backport:release-3.0
    // =====================================================================
    function getBackportBranchesFromLabels() {
        const names = new Set();
        const sidebar = getSidebarEl();
        if (!sidebar) return [];

        // GitHub uses several DOM structures across UI versions; try them all
        const selectors = [
            '[data-testid="sidebar-labels"] a[data-name]',
            '[data-testid="labels-section"] a[data-name]',
            '.sidebar-labels a[data-name]',
            '.js-issue-labels a[data-name]',
            '.IssueLabel[data-name]',
            'a[href*="/labels/backport"]',
            // Overview view: label tokens link to an issue search, no data-name
            'section[aria-label="Labels"] a[href*="label%3A"]',
        ];

        for (const sel of selectors) {
            sidebar.querySelectorAll(sel).forEach(el => {
                const raw = (el.getAttribute('data-name') || el.textContent || '').trim();
                // Decode URL-encoded names (e.g. backport%2F3.9.x)
                let name = raw;
                try { name = decodeURIComponent(raw.replace(/\+/g, ' ')); } catch (_) {}
                // Matches: "backport/3.9.x"  "backport-4.0"  "backport next/3.10.x"  "backport: foo"
                const m = name.match(/^backport[\s\/\-:]+(.+)/i);
                if (m) names.add(m[1].trim());
            });
        }

        return [...names];
    }

    // =====================================================================
    // Collect all backport-related PR links visible on the current page.
    //
    // Returns { id, url, branch } — branch is resolved in this priority:
    //   1. Link text contains "[backport -> branch]" or "[backport: branch]"
    //      e.g. title "[backport -> next/3.11.x.x] fix..." → "next/3.11.x.x"
    //   2. Surrounding comment text matches "backport to X" / "backport PR for X"
    //   3. null — resolved later by fetching the target PR page (baseBranch)
    //
    // Two sources:
    //   1. Comments mentioning "backport"
    //   2. Timeline "mentioned this pull request" / "referenced this pull request" events
    // =====================================================================
    function findLinkedPRsFromPage(originalPrNumber) {
        const seen = new Map();
        const results = [];

        const add = (url, branch, backportHint = false) => {
            const prNum = url.match(/\/pull\/(\d+)/)?.[1];
            if (!prNum || prNum === String(originalPrNumber)) return;

            if (seen.has(url)) {
                const existing = results[seen.get(url)];
                if (existing) {
                    if (!existing.branch && branch) existing.branch = branch;
                    existing.backportHint = existing.backportHint || backportHint || hasBackportToken(branch);
                }
                return;
            }

            seen.set(url, results.length);
            results.push({ id: prNum, url, branch: branch || null, backportHint: backportHint || hasBackportToken(branch) });
        };

        // Extract branch from PR title format: "[backport -> next/3.11.x.x] ..."
        //   also covers: "[backport: next/3.11.x.x]", "[backport → next/3.11.x.x]"
        const BRANCH_FROM_TITLE = /\[backport\s*(?:(?:->|→|:)\s*)?([\w.\-\/]+)\]/i;

        // Extract branch from surrounding text: "backport to X", "backport PR for X", "backport -> X"
        const BRANCH_IN_TEXT = /(?:backport(?:\s+to|\s+pr\s+for|\s*->?|\s*→))\s+([\w.\-\/]+)/i;

        const getLinkText = (link) => [
            link.textContent || '',
            link.getAttribute('title') || '',
            link.getAttribute('aria-label') || '',
        ].join(' ');

        const branchFromLink = (link) => {
            const m = getLinkText(link).match(BRANCH_FROM_TITLE);
            return m ? m[1] : null;
        };

        const linkMentionsBackport = (link) => hasBackportToken(getLinkText(link));

        // Source 1: comments mentioning "backport"
        document.querySelectorAll(COMMENT_BODY_SEL).forEach(comment => {
            if (!/backport/i.test(comment.textContent)) return;
            const textMatch = comment.textContent.match(BRANCH_IN_TEXT);
            const textBranch = (textMatch && !textMatch[1].startsWith('#')) ? textMatch[1] : null;
            comment.querySelectorAll('a[href*="/pull/"]').forEach(link => {
                const branchHint = branchFromLink(link) || textBranch;
                add(link.href, branchHint, linkMentionsBackport(link) || hasBackportToken(branchHint));
            });
        });

        // Source 2: timeline cross-reference events
        // GitHub React uses various class/testid combos across versions; try them all.
        document.querySelectorAll(
            '.js-timeline-item, [data-testid="timeline-item"], ' +
            '[data-testid*="cross-reference"], ' +
            '.TimelineItem, [class*="TimelineItem"]'
        ).forEach(item => {
            const itemText = item.textContent || '';
            if (!/mentioned this|referenced this|was referenced|added a commit/i.test(itemText)) return;
            if (!hasBackportToken(itemText)) return;

            item.querySelectorAll('a[href*="/pull/"]').forEach(link => {
                const branchHint = branchFromLink(link);
                add(link.href, branchHint, linkMentionsBackport(link) || hasBackportToken(branchHint));
            });
        });

        // Source 3: any PR link anywhere on the page whose visible text contains
        // "[backport -> branch]". Catches bot-posted links and collapsed timeline
        // events that Source 2 misses.
        document.querySelectorAll('a[href*="/pull/"]').forEach(link => {
            const b = branchFromLink(link);
            if (linkMentionsBackport(link) || hasBackportToken(b)) add(link.href, b, true);
        });

        return results;
    }

    // =====================================================================
    // Fallback: search the repo's PR list for backport PRs mentioning the
    // original PR number. Used when cross-reference timeline events are
    // paginated/collapsed and therefore absent from the DOM.
    // =====================================================================
    async function fetchBackportPRsFromSearch(repo, originalPrNumber) {
        const BRANCH_FROM_TITLE = /\[backport\s*(?:(?:->|→|:)\s*)?([\w.\-\/]+)\]/i;
        const seen = new Set();
        const results = [];

        const parsePage = (html) => {
            const doc = new DOMParser().parseFromString(html, 'text/html');

            // Preferred: GitHub now renders the PR list as a React app; results
            // live in an embedded JSON payload instead of <a> elements.
            doc.querySelectorAll('script[type="application/json"]').forEach(script => {
                if (!script.textContent.includes('repoPullsDashboardContentRoute')) return;
                try {
                    const route = JSON.parse(script.textContent).payload.repoPullsDashboardContentRoute;
                    (route.results || []).forEach(r => {
                        const prNum = String(r.number);
                        if (prNum === String(originalPrNumber) || seen.has(prNum)) return;
                        const title = r.title || '';
                        seen.add(prNum);
                        const bm = title.match(BRANCH_FROM_TITLE);
                        results.push({
                            id: prNum,
                            url: r.permalink || `https://github.com/${repo}/pull/${prNum}`,
                            branch: bm ? bm[1] : null,
                            backportHint: hasBackportToken(title) || hasBackportToken(bm ? bm[1] : null),
                        });
                    });
                } catch (_) {}
            });

            // Fallback: server-rendered <a> links (older GitHub UI).
            doc.querySelectorAll('a[href*="/pull/"]').forEach(link => {
                const m = link.href.match(/\/pull\/(\d+)/);
                if (!m) return;
                const prNum = m[1];
                if (prNum === String(originalPrNumber) || seen.has(prNum)) return;
                const title = link.textContent.trim();
                seen.add(prNum);
                const bm = title.match(BRANCH_FROM_TITLE);
                try {
                    const u = new URL(link.href);
                    results.push({
                        id: prNum,
                        url: `${u.origin}${u.pathname}`,
                        branch: bm ? bm[1] : null,
                        backportHint: hasBackportToken(title) || hasBackportToken(bm ? bm[1] : null),
                    });
                } catch (_) {}
            });
        };

        const base = `https://github.com/${repo}/pulls?q=is%3Apr+${originalPrNumber}`;
        await Promise.all(['+is%3Aopen', '+is%3Amerged', '+is%3Aclosed'].map(async state => {
            try {
                const resp = await fetchWithTimeout(base + state, { headers: { Accept: 'text/html' } });
                if (resp.ok) parsePage(await resp.text());
            } catch (_) {}
        }));

        if (DEBUG) console.log(`${PREFIX} search fallback found ${results.length} backport PR(s)`);
        return results;
    }

    // Rails scopes each authenticity token to one path + method, and GitHub's
    // React pages no longer carry a reusable global <meta name="csrf-token">.
    // So read the token from the run page, which renders (or embeds) the very
    // re-run form we are about to submit.
    async function getRerunAuthenticityToken(repo, runId, prNumber) {
        const pageUrl = `https://github.com/${repo}/actions/runs/${runId}`
            + (prNumber ? `?pr=${prNumber}` : '');
        const resp = await fetchWithTimeout(pageUrl, { headers: { Accept: 'text/html' } });
        if (!resp.ok) return null;
        const doc = new DOMParser().parseFromString(await resp.text(), 'text/html');

        const formInput = doc.querySelector('form[action*="rerequest_check_suite"] input[name="authenticity_token"]');
        if (formInput && formInput.value) return formInput.value;

        // React pages embed the token instead of rendering the form. Two shapes
        // show up: a path->token map keyed by the route, or a token field
        // sitting next to the re-run URL in the same object.
        const TOKEN_KEY = /csrf|authenticity|token/i;
        for (const script of doc.querySelectorAll('script[type="application/json"]')) {
            if (!script.textContent.includes('rerequest_check_suite')) continue;
            let data;
            try { data = JSON.parse(script.textContent); } catch (_) { continue; }

            let found = null;
            (function search(obj) {
                if (found || !obj || typeof obj !== 'object') return;

                let urlSibling = false;
                for (const key in obj) {
                    if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
                    const value = obj[key];

                    if (key.includes('rerequest_check_suite')) {
                        if (typeof value === 'string') { found = value; return; }
                        if (value && typeof value === 'object') {
                            const token = value.put || value.post
                                || Object.values(value).find(v => typeof v === 'string');
                            if (token) { found = token; return; }
                        }
                    }
                    if (typeof value === 'string' && value.includes('rerequest_check_suite')) {
                        urlSibling = true;
                    }
                }

                if (urlSibling) {
                    for (const key in obj) {
                        if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
                        if (TOKEN_KEY.test(key) && typeof obj[key] === 'string' && obj[key]) {
                            found = obj[key];
                            return;
                        }
                    }
                }

                for (const key in obj) {
                    if (Object.prototype.hasOwnProperty.call(obj, key)) search(obj[key]);
                }
            })(data);
            if (found) return found;
        }

        const meta = doc.querySelector('meta[name="csrf-token"]');
        return meta && meta.content ? meta.content : null;
    }

    async function rerunWorkflow(repo, runId, prNumber, failedOnly = true) {
        // GitHub's website does NOT expose the documented REST paths
        // (`/actions/runs/{id}/rerun` and `/rerun-failed-jobs`) as session
        // routes — POSTing to them returns a generic "Oh no, your browser did
        // something unexpected" error page (422), not a real API response.
        // The PR checks UI's own "Re-run failed jobs" button instead form-POSTs
        // to this route with a Rails method-override body (`_method=put`) plus
        // `authenticity_token` and `only_failed_check_runs`, confirmed from the
        // browser's actual request.
        const endpoint = failedOnly
        ? `https://api.github.com/repos/${repo}/actions/runs/${runId}/rerun-failed-jobs`
        : `https://api.github.com/repos/${repo}/actions/runs/${runId}/rerun`;
        const sessionUrl = `https://github.com/${repo}/actions/runs/${runId}/rerequest_check_suite`
            + (prNumber ? `?pr=${prNumber}` : '');

        let sessionOk = false;
        const csrf = await getRerunAuthenticityToken(repo, runId, prNumber);
        if (csrf) {
            const body = new URLSearchParams({ _method: 'put', authenticity_token: csrf });
            if (failedOnly) body.set('only_failed_check_runs', 'true');
            const resp = await fetchWithTimeout(sessionUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: body.toString(),
            });
            sessionOk = resp.ok;
        }

        if (!sessionOk) {
            // Fallback: use the GitHub API with a PAT if session auth fails
            // You can store a PAT in GM_getValue/GM_setValue
            const token = await GM_getValue('github_pat', '');
            if (!token) {
                throw new Error(csrf ? 'Re-run rejected by GitHub' : 'No CSRF token found');
            }
            const apiResp = await fetchWithTimeout(endpoint, {
                method: 'POST',
                headers: {
                    'Authorization': `token ${token}`,
                    'Accept': 'application/vnd.github+json',
                },
            });
            if (!apiResp.ok) throw new Error(`API returned ${apiResp.status}`);
        }
    }

    function findOriginalPrInCommentRoot(commentRoot, repo, currentPrNumber) {
        if (!commentRoot) return null;

        const candidates = [];
        const seen = new Set();
        const text = commentRoot.textContent || '';

        const addCandidate = (prNumber, url, score) => {
            if (!prNumber || String(prNumber) === String(currentPrNumber)) return;
            const key = `${prNumber}:${url}`;
            if (seen.has(key)) return;
            seen.add(key);
            candidates.push({ id: String(prNumber), url, score });
        };

        const textPatterns = [
            /backport(?:\s+of|\s+for)?\s+#(\d+)/ig,
            /original\s+pr[:\s]+#(\d+)/ig,
            /cherry[- ]picked\s+from\s+#(\d+)/ig,
            /source\s+pr[:\s]+#(\d+)/ig,
        ];

        for (const pattern of textPatterns) {
            let match;
            while ((match = pattern.exec(text)) !== null) {
                addCandidate(match[1], buildPullUrl(repo, match[1]), 40);
            }
        }

        commentRoot.querySelectorAll('a[href*="/pull/"]').forEach((link, index) => {
            const parsed = parseGithubUrl(link.href);
            if (!parsed || parsed.repo !== repo) return;

            let score = Math.max(10 - index, 1);
            const linkText = link.textContent.trim();
            if (/^#?\d+$/.test(linkText) || linkText.includes(parsed.prNumber)) score += 5;
            if (/backport of|original pr|cherry[- ]picked from|source pr/i.test(text)) score += 10;

            addCandidate(parsed.prNumber, buildPullUrl(parsed.repo, parsed.prNumber), score);
        });

        candidates.sort((left, right) => right.score - left.score || Number(right.id) - Number(left.id));
        return candidates[0] || null;
    }

    async function findOriginalPrForBackport(repo, currentPrNumber) {
        const firstComment = document.querySelector(FIRST_COMMENT_SEL);
        const localCandidate = findOriginalPrInCommentRoot(firstComment, repo, currentPrNumber);
        if (localCandidate) return localCandidate;

        try {
            const resp = await fetchWithTimeout(classicPullUrl(buildPullUrl(repo, currentPrNumber)), { headers: { Accept: 'text/html' } });
            if (!resp.ok) return null;
            const html = await resp.text();
            const doc = new DOMParser().parseFromString(html, 'text/html');
            const remoteFirstComment = doc.querySelector(FIRST_COMMENT_SEL);
            return findOriginalPrInCommentRoot(remoteFirstComment, repo, currentPrNumber);
        } catch (_) {
            return null;
        }
    }

    // Fast state check for the PR we're currently viewing — reads the live DOM
    // directly instead of re-serialising + re-parsing the entire page HTML.
    function getMainPRStateFromDOM() {
        const badge = document.querySelector(STATE_BADGE_SEL + ', .gh-header-meta .State');
        if (badge) {
            const t = badge.textContent.toLowerCase();
            if (t.includes('merged')) return 'MERGED';
            if (t.includes('closed')) return 'CLOSED';
            if (t.includes('open'))   return 'OPEN';
        }

        // Overview view has no .State badge; the state lives in the payload.
        const currentPr = parseGithubUrl(window.location.href);
        const reactPr = findReactPullRequest(document, currentPr ? currentPr.prNumber : null);
        if (reactPr && typeof reactPr.state === 'string') {
            const m = reactPr.state.match(/(?:^|_)(OPEN|MERGED|CLOSED)$/);
            if (m) return m[1];
        }
        return null;
    }

    function shouldRunSafetyPoll() {
        return document.visibilityState === 'visible' && !document.hidden;
    }

    // True while at least one row still has CI in flight. Manager approval is
    // deliberately not included — it waits on a person, not on a job, so it
    // would keep the poll running for days.
    function hasRunningCi() {
        return backportData.some(entry =>
            entry.hasPR && !entry.merged && !entry.closed &&
            (entry.ciStatus === 'pending' || entry.ciStatus === 'fetching')
        );
    }

    function waitBeforeRetry(retryCount) {
        const delay = Math.min(250 * (retryCount + 1), 1500);
        return new Promise(resolve => setTimeout(resolve, delay));
    }

    function clearInitRetryTimer() {
        if (!initRetryTimer) return;
        clearTimeout(initRetryTimer);
        initRetryTimer = null;
    }

    function scheduleInitRetry(delay = 250) {
        if (initRetryTimer) return;
        initRetryTimer = setTimeout(() => {
            initRetryTimer = null;
            init();
        }, delay);
    }

    function getStateRank(entry) {
        const state = entry.state || (entry.merged ? 'MERGED' : entry.closed ? 'CLOSED' : 'OPEN');
        if (state === 'MERGED') return 3;
        if (state === 'OPEN') return 2;
        if (state === 'CLOSED') return 1;
        return 0;
    }

    function getPrNumberValue(candidate) {
        return Number.parseInt(candidate?.id, 10) || 0;
    }

    function shouldReplaceBranchEntry(currentEntry, nextInfo, nextCandidate) {
        if (!currentEntry || !currentEntry.hasPR) return true;

        const currentPrNumber = getPrNumberValue(currentEntry);
        const nextPrNumber = getPrNumberValue(nextCandidate);
        if (nextPrNumber === currentPrNumber) return true;

        const currentRank = getStateRank(currentEntry);
        const nextRank = getStateRank(nextInfo);
        if (nextRank !== currentRank) return nextRank > currentRank;

        return nextPrNumber > currentPrNumber;
    }

    function upsertBranchEntry(dataMap, branch, candidate, info) {
        if (!dataMap.has(branch)) {
            dataMap.set(branch, {
                branch, hasLabel: false, hasPR: true, missing: false,
                id: candidate.id, url: candidate.url,
                ...info,
            });
            return;
        }

        const entry = dataMap.get(branch);
        if (!shouldReplaceBranchEntry(entry, info, candidate)) return;

        Object.assign(entry, info, {
            branch,
            id: candidate.id,
            url: candidate.url,
            hasPR: true,
            missing: false,
        });
    }

    function syncRenderableBackportData(dataMap, includeMissing = false, includePendingLabels = false) {
        backportData = [...dataMap.values()].filter(entry => {
            if (entry.hasPR) return true;
            if (!entry.hasLabel || entry.hasPR) return false;
            return includeMissing || includePendingLabels;
        });
    }

    function getBackportDomSignals(prNumber) {
        return {
            labelBranches: getBackportBranchesFromLabels(),
            linked: findLinkedPRsFromPage(prNumber),
        };
    }

    async function waitForBackportDomSignals(prNumber, timeout = 1500) {
        const initial = getBackportDomSignals(prNumber);
        if (initial.labelBranches.length > 0 || initial.linked.length > 0) {
            return initial;
        }

        const roots = [
            getSidebarEl(),
            document.querySelector('#discussion_bucket, [data-testid="issue-viewer"], [data-testid="issue-body"]'),
        ].filter(Boolean);

        if (roots.length === 0) {
            await waitBeforeRetry(0);
            return getBackportDomSignals(prNumber);
        }

        return new Promise(resolve => {
            let settled = false;
            const observer = new MutationObserver(() => {
                const current = getBackportDomSignals(prNumber);
                if (current.labelBranches.length === 0 && current.linked.length === 0) return;
                finish(current);
            });

            const finish = (result) => {
                if (settled) return;
                settled = true;
                observer.disconnect();
                clearTimeout(timer);
                resolve(result || getBackportDomSignals(prNumber));
            };

            for (const root of roots) {
                observer.observe(root, { childList: true, subtree: true });
            }

            const timer = setTimeout(() => finish(), timeout);
        });
    }

    // =====================================================================
    // MAIN SCAN: DOM-only, no external API calls
    // =====================================================================
    async function attemptAutoScan(retryCount, prContext, options = {}) {
        const keepExistingUi = options.keepExistingUi === true;
        const currentRepoData = parseGithubUrl(window.location.href);
        if (!currentRepoData) return;

        const { repo, prNumber } = currentRepoData;

        // ── BACKPORT PR view: show the original PR ────────────────────────
        if (prContext.isBackport) {
            lastPrState = "IGNORED";

            const found = [];
            const originalPr = await findOriginalPrForBackport(repo, prNumber);
            if (originalPr && !found.some(f => f.url === originalPr.url)) {
                found.push({ branch: 'Original PR', url: originalPr.url, id: originalPr.id });
            }

            if (found.length > 0) {
                const nextData = found.map(pr => ({
                    ...pr, hasLabel: false, hasPR: true, missing: false,
                    id: parseGithubUrl(pr.url)?.prNumber || '?',
                    ciStatus: 'fetching', merged: false, closed: false,
                    jumpUrl: pr.url, tooltip: "Fetching...",
                }));
                if (!keepExistingUi) {
                    backportData = nextData;
                    renderListUI();
                }

                for (const pr of nextData) {
                    const parsed = parseGithubUrl(pr.url);
                    if (!parsed) continue;
                    const info = await getPrStatus(parsed.repo, parsed.prNumber);
                    Object.assign(pr, { merged: info.merged, closed: info.closed, ciStatus: info.ciStatus, jumpUrl: info.jumpUrl, tooltip: info.tooltip, approvers: info.approvers, requiredApprovals: info.requiredApprovals });
                    if (!keepExistingUi) {
                        backportData = nextData;
                        renderListUI();
                    }
                }

                backportData = nextData;
                renderListUI();
            } else if (retryCount < 6) {
                await waitBeforeRetry(retryCount);
                return attemptAutoScan(retryCount + 1, prContext, options);
            } else {
                const root = document.getElementById('backport-ui-root');
                if (root) root.innerHTML = `<div class="color-fg-muted f6">No original PR found.</div>`;
            }
            return;
        }

        // ── MAIN PR view ──────────────────────────────────────────────────

        // 1. Check if main PR is merged — fast DOM read, no HTTP fetch
        const domState = getMainPRStateFromDOM();
        if (domState && domState !== 'MERGED') {
            lastPrState = domState;
            const root = document.getElementById('backport-ui-root');
            if (root) root.innerHTML = `<div class="color-fg-muted f6">PR is ${domState}. Waiting for merge.</div>`;
            return;
        }
        if (!domState) {
            // DOM not ready yet — fall back to fetch (should be rare)
            const mainPrInfo = await getPrStatus(repo, prNumber);
            lastPrState = mainPrInfo.state;
            if (mainPrInfo.state !== 'MERGED') {
                const root = document.getElementById('backport-ui-root');
                if (root) root.innerHTML = `<div class="color-fg-muted f6">PR is ${mainPrInfo.state}. Waiting for merge.</div>`;
                return;
            }
        }
        lastPrState = 'MERGED';

        const searchHitsPromise = fetchBackportPRsFromSearch(repo, prNumber);

        // 2. Get label branches (expected targets) + linked PRs from DOM
        let { labelBranches, linked } = getBackportDomSignals(prNumber);

        // On original PR pages GitHub often renders sidebar labels and timeline
        // links a bit after the sidebar itself. Wait briefly and reactively for
        // those surfaces instead of backing off in multi-second retry steps.
        if (labelBranches.length === 0 && linked.length === 0) {
            ({ labelBranches, linked } = await waitForBackportDomSignals(prNumber));
        }

        // 3. Seed dataMap from labels — all start as "missing" until we find a PR
        const dataMap = new Map();
        for (const branch of labelBranches) {
            dataMap.set(branch, {
                branch, hasLabel: true, hasPR: false, missing: false,
                id: null, url: null, state: null,
                merged: false, closed: false,
                ciStatus: 'fetching', tooltip: 'Looking up...', jumpUrl: null,
            });
        }

        const renderPendingRows = () => {
            if (keepExistingUi) return;
            syncRenderableBackportData(dataMap, false, true);
            if (backportData.length > 0) renderListUI();
        };

        if (labelBranches.length > 0) {
            renderPendingRows();
        }

        // 4. Fetch all linked PRs in parallel — each one updates the UI as it resolves.
        //    Branch: prefer candidate.branch (from comment text), fallback to baseBranch
        //    extracted from fetched HTML. Skip if neither is available.
        await Promise.all(linked.map(async (candidate) => {
            const parsed = parseGithubUrl(candidate.url);
            if (!parsed) return;

            const info   = await getPrStatus(parsed.repo, parsed.prNumber);
            if (!info.isBackportPr) return;
            const branch = candidate.branch || info.baseBranch;

            if (!branch) return; // can't determine branch — skip

            upsertBranchEntry(dataMap, branch, candidate, info);

            if (!keepExistingUi) {
                syncRenderableBackportData(dataMap, false);
                if (backportData.length > 0) renderListUI();
            }
        }));

        // 5. Always run the GitHub PR search fallback.
        //    This catches two cases:
        //    a. Labeled entries whose "referenced this" timeline events are
        //       paginated/collapsed and therefore absent from the DOM.
        //    b. Unlabeled BP branches (e.g. ai-master) that have no label entry
        //       but do have a real backport PR — these would be silently skipped
        //       if we only ran this fallback when labeled entries were missing.
        const searchHits = await searchHitsPromise;

        await Promise.all(searchHits.map(async (candidate) => {
            const parsed = parseGithubUrl(candidate.url);
            if (!parsed) return;
            const info   = await getPrStatus(parsed.repo, parsed.prNumber);
            if (!info.isBackportPr) return;
            const branch = candidate.branch || info.baseBranch;
            if (!branch) return;

            upsertBranchEntry(dataMap, branch, candidate, info);

            if (!keepExistingUi) {
                syncRenderableBackportData(dataMap, false);
                if (backportData.length > 0) renderListUI();
            }
        }));

        if (dataMap.size === 0) {
            const root = document.getElementById('backport-ui-root');
            if (root) root.innerHTML = `<div class="color-fg-muted f6">No backports found.</div>`;
            return;
        }

        // 6. Any label entry still without a PR is genuinely missing
        for (const entry of dataMap.values()) {
            if (!entry.hasPR) {
                entry.missing = true;
                entry.ciStatus = 'missing';
                entry.tooltip  = `No backport PR found for ${entry.branch}`;
            }
        }
        syncRenderableBackportData(dataMap, true);
        renderListUI();
    }

    // "approved/required", e.g. "1/2".
    function formatApprovalRatio(pr) {
        const required = pr.requiredApprovals != null ? pr.requiredApprovals : DEFAULT_REQUIRED_APPROVALS;
        return `${(pr.approvers || []).length}/${required}`;
    }

    // Re-run the workflow runs behind a PR's checks. A PR usually spreads its
    // checks over several workflow runs, so rerun every affected run, not just
    // the first. Resolves with how many runs were restarted.
    async function rerunPrWorkflows(pr, failedOnly) {
        const parsed = parseGithubUrl(pr.url);
        const repo = parsed ? parsed.repo : '';
        const runIds = failedOnly && pr.failedWorkflowRunIds && pr.failedWorkflowRunIds.length > 0
            ? pr.failedWorkflowRunIds
            : pr.workflowRunIds;

        let triggered = 0;
        let lastError = null;
        for (const runId of runIds) {
            try {
                await rerunWorkflow(repo, runId, pr.id, failedOnly);
                triggered++;
            } catch (e) {
                lastError = e;
            }
        }
        if (triggered === 0) throw lastError || new Error('No run was restarted');

        // Give GitHub a moment to requeue the jobs, then pick up the new state
        // so the row flips to RUNNING and the background poll takes it from there.
        setTimeout(() => {
            if (lastPrContext) refreshScan(lastPrContext, { silent: true });
        }, 5000);

        return { triggered, total: runIds.length };
    }

    // =====================================================================
    // CHECKS BUBBLE: opened from the status icon of a backport. On FAIL it
    // lists the failed checks with a "re-run failed" button; on RUNNING it
    // lists the checks still in flight. Lives on <body> so the sidebar
    // cannot clip it.
    // =====================================================================
    const CHECKS_POPOVER_KINDS = {
        failed: { title: 'Failed checks', checksKey: 'failedChecks', icon: OCTICONS.x, empty: 'GitHub did not report which checks failed.' },
        running: { title: 'Running checks', checksKey: 'runningChecks', icon: OCTICONS.dot, empty: 'GitHub did not report which checks are running.' },
    };

    // Which bubble a row's status icon opens, if any.
    function getChecksPopoverKind(ciStatus) {
        if (ciStatus === 'test_fail') return 'failed';
        if (ciStatus === 'pending') return 'running';
        return null;
    }

    let checksPopover = null; // { el, anchor, pr, kind, busy, cleanup }

    function closeChecksPopover() {
        if (!checksPopover) return;
        checksPopover.cleanup();
        checksPopover.el.remove();
        checksPopover = null;
    }

    function toggleChecksPopover(anchor, pr, kind) {
        if (checksPopover && checksPopover.anchor === anchor) {
            closeChecksPopover();
            return;
        }
        openChecksPopover(anchor, pr, kind);
    }

    function openChecksPopover(anchor, pr, kind) {
        closeChecksPopover();
        const spec = CHECKS_POPOVER_KINDS[kind];

        const pop = document.createElement('div');
        pop.id = 'backport-checks-popover';
        pop.setAttribute('role', 'dialog');
        pop.setAttribute('aria-label', `${spec.title} of #${pr.id}`);
        pop.style.cssText = 'position:absolute;z-index:100;width:320px;max-width:calc(100vw - 16px);'
            + 'padding:8px 12px;font-size:12px;border-radius:6px;'
            + 'background:var(--overlay-bgColor, var(--color-canvas-overlay, #fff));'
            + 'border:1px solid var(--borderColor-default, var(--color-border-default));'
            + 'box-shadow:var(--shadow-floating-large, var(--color-shadow-large));';
        // Keep clicks inside the bubble from reaching GitHub's own handlers.
        pop.addEventListener('click', event => event.stopPropagation());

        const checks = pr[spec.checksKey] || [];

        const heading = document.createElement('div');
        heading.className = 'text-bold mb-2';
        heading.textContent = `${spec.title} (${checks.length}) · #${pr.id} ${pr.branch}`;
        pop.appendChild(heading);

        if (checks.length > 0) {
            const list = document.createElement('ul');
            list.style.cssText = 'list-style:none;margin:0;padding:0;max-height:240px;overflow-y:auto;';
            for (const check of checks) {
                const item = document.createElement('li');
                item.className = 'd-flex flex-items-start';
                item.style.cssText = 'gap:6px;padding:2px 0;';

                const icon = document.createElement('span');
                icon.style.cssText = 'line-height:0;flex-shrink:0;margin-top:1px;';
                icon.innerHTML = spec.icon;
                item.appendChild(icon);

                const name = document.createElement(check.url ? 'a' : 'span');
                name.textContent = check.name;
                name.style.wordBreak = 'break-word';
                if (check.url) {
                    name.href = check.url;
                    name.target = '_blank';
                    name.rel = 'noopener noreferrer';
                    name.className = 'Link--primary';
                    name.title = 'Open CI results';
                }
                item.appendChild(name);

                // Running checks can be queued or in progress; say which.
                if (kind === 'running' && check.state) {
                    const state = document.createElement('span');
                    state.className = 'color-fg-muted';
                    state.style.cssText = 'margin-left:auto;padding-left:6px;white-space:nowrap;';
                    state.textContent = check.state.toLowerCase().replace(/_/g, ' ');
                    item.appendChild(state);
                }
                list.appendChild(item);
            }
            pop.appendChild(list);
        } else {
            const empty = document.createElement('div');
            empty.className = 'color-fg-muted';
            empty.textContent = spec.empty;
            pop.appendChild(empty);
        }

        if (kind === 'failed') appendRerunFailedButton(pop, pr);

        document.body.appendChild(pop);

        // Right-align the bubble under the icon, kept inside the viewport.
        const rect = anchor.getBoundingClientRect();
        const maxLeft = window.scrollX + document.documentElement.clientWidth - pop.offsetWidth - 8;
        const left = Math.max(window.scrollX + 8, Math.min(window.scrollX + rect.right - pop.offsetWidth, maxLeft));
        pop.style.left = `${left}px`;
        pop.style.top = `${window.scrollY + rect.bottom + 6}px`;

        const onPointerDown = (event) => {
            if (pop.contains(event.target) || anchor.contains(event.target)) return;
            closeChecksPopover();
        };
        const onKeyDown = (event) => {
            if (event.key === 'Escape') closeChecksPopover();
        };
        const onResize = () => closeChecksPopover();
        document.addEventListener('mousedown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown);
        window.addEventListener('resize', onResize);

        checksPopover = {
            el: pop, anchor, pr, kind, busy: false,
            cleanup: () => {
                document.removeEventListener('mousedown', onPointerDown, true);
                document.removeEventListener('keydown', onKeyDown);
                window.removeEventListener('resize', onResize);
            },
        };
    }

    function appendRerunFailedButton(pop, pr) {
        const canRerun = pr.workflowRunIds && pr.workflowRunIds.length > 0;
        const rerunBtn = document.createElement('button');
        rerunBtn.type = 'button';
        rerunBtn.className = 'btn btn-sm btn-block mt-2';
        rerunBtn.textContent = 'Re-run failed jobs';
        rerunBtn.disabled = !canRerun;
        if (!canRerun) rerunBtn.title = 'No GitHub Actions run found for these checks';
        pop.appendChild(rerunBtn);

        const message = document.createElement('div');
        message.className = 'color-fg-muted mt-1';
        message.hidden = true;
        pop.appendChild(message);

        rerunBtn.addEventListener('click', async (event) => {
            event.preventDefault();
            event.stopPropagation();
            const state = checksPopover;
            if (state) state.busy = true;
            rerunBtn.disabled = true;
            rerunBtn.textContent = 'Re-running…';
            message.hidden = true;
            try {
                const { triggered, total } = await rerunPrWorkflows(pr, true);
                rerunBtn.textContent = `Triggered ${triggered}/${total}`;
            } catch (e) {
                rerunBtn.textContent = 'Re-run failed jobs';
                rerunBtn.disabled = false;
                message.textContent = `Failed: ${e.message}`;
                message.hidden = false;
            } finally {
                if (state) state.busy = false;
            }
        });
    }

    // =====================================================================
    // RENDER: shows found PRs, missing entries, and two copy buttons
    // =====================================================================
    function renderListUI() {
        const root = document.getElementById('backport-ui-root');
        if (!root) return;

        // The rows are about to be rebuilt, so the bubble would point at a
        // detached icon. Close it, and reopen it on the new icon if that PR
        // is still in the same state, now with fresh checks. Skip the reopen
        // while a rerun is in flight so the button cannot be clicked twice.
        const reopenPopoverFor = checksPopover && !checksPopover.busy
            ? { url: checksPopover.pr.url, kind: checksPopover.kind }
            : null;
        let reopenPopover = null;
        closeChecksPopover();

        root.innerHTML = "";

        const list = document.createElement('div');
        list.className = "pb-1";

        backportData.forEach(pr => {
            const row = document.createElement('div');
            row.className = "d-flex flex-items-center mb-2";
            row.setAttribute('title', pr.tooltip || '');

            // Left: PR link (or plain branch name if missing)
            const labelDiv = document.createElement('div');
            labelDiv.className = "flex-auto min-width-0";
            if (!pr.hasPR) {
                const branchSpan = document.createElement('span');
                branchSpan.className = 'color-fg-muted';
                branchSpan.textContent = pr.branch;
                labelDiv.appendChild(branchSpan);
            } else {
                const prLink = document.createElement('a');
                prLink.href = pr.url;
                prLink.className = 'Link--primary text-bold no-underline';
                prLink.target = '_blank';
                prLink.rel = 'noopener noreferrer';
                prLink.textContent = `#${pr.id}`;

                const branchSpan = document.createElement('span');
                branchSpan.className = 'color-fg-muted ml-1';
                branchSpan.textContent = pr.branch;

                labelDiv.appendChild(prLink);
                labelDiv.appendChild(branchSpan);
            }

            // Right: status badge / icon
            const iconDiv = document.createElement('div');
            iconDiv.className = "d-flex flex-items-center";

            if (pr.missing) {
                iconDiv.innerHTML =
                    `<span style="color:var(--color-attention-fg);border:1px solid var(--color-attention-emphasis);padding:1px 5px;border-radius:2em;font-size:0.85em;">Missing</span>`;
            } else if (!pr.hasPR) {
                iconDiv.innerHTML = OCTICONS.sync.replace('octicon-sync', 'octicon-sync anim-rotate');
            } else if (pr.merged) {
                iconDiv.innerHTML =
                    `<span class="Label Label--secondary mr-1" style="background:var(--color-done-subtle);color:var(--color-done-fg);">Merged</span>${OCTICONS.check}`;
            } else if (pr.closed) {
                iconDiv.innerHTML = `<span style="opacity:0.5">${OCTICONS.x}</span>`;
            } else {
                const statusWrap = document.createElement('span');
                statusWrap.className = 'd-flex flex-items-center';
                statusWrap.style.gap = '4px';

                // Approved / required approvals, with the approvers named on hover.
                const approvers = pr.approvers || [];
                const approvalBadge = document.createElement('span');
                approvalBadge.className = 'd-flex flex-items-center';
                approvalBadge.style.cssText = 'gap:1px;font-size:0.85em;'
                    + (approvers.length > 0 ? 'color:var(--color-success-fg);' : 'color:var(--color-fg-muted);');
                approvalBadge.title = (approvers.length > 0
                    ? `Approved by ${approvers.join(', ')}`
                    : 'No approvals yet') + ` (${formatApprovalRatio(pr).split('/')[1]} required)`;
                // Drop the hardcoded colour class so the icon follows the
                // count's colour instead of always rendering green.
                approvalBadge.innerHTML = OCTICONS.check.replace('color-fg-success', '');
                const approvalCount = document.createElement('span');
                approvalCount.textContent = formatApprovalRatio(pr);
                approvalBadge.appendChild(approvalCount);

                const statusBadge = document.createElement('span');
                statusBadge.textContent = getOpenPrStatusLabel(pr.ciStatus);
                statusBadge.style.cssText = getOpenPrStatusBadgeStyle(pr.ciStatus);

                // On failure the red X opens a bubble listing the failed checks,
                // which also holds the "re-run failed" action, and while running
                // the dot opens one listing the checks still in flight. On error
                // the icon reruns every job directly when we have a workflow run
                // to target.
                const popoverKind = getChecksPopoverKind(pr.ciStatus);
                const canRestartAll = pr.workflowRunIds && pr.workflowRunIds.length > 0 &&
                    pr.ciStatus === 'error';
                const iconLabel = 'Re-run all jobs';

                const statusIcon = document.createElement(popoverKind || canRestartAll ? 'button' : 'span');
                statusIcon.className = 'd-flex flex-items-center';
                statusIcon.innerHTML = getOpenPrStatusIcon(pr.ciStatus);

                if (popoverKind || canRestartAll) {
                    statusIcon.type = 'button';
                    statusIcon.style.cssText = 'background:none;border:none;padding:0;cursor:pointer;line-height:0;';
                }

                if (popoverKind) {
                    statusIcon.title = `Show ${CHECKS_POPOVER_KINDS[popoverKind].title.toLowerCase()}`;
                    statusIcon.setAttribute('aria-haspopup', 'dialog');
                    statusIcon.addEventListener('click', (event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        toggleChecksPopover(statusIcon, pr, popoverKind);
                    });
                    if (reopenPopoverFor && reopenPopoverFor.url === pr.url && reopenPopoverFor.kind === popoverKind) {
                        reopenPopover = { anchor: statusIcon, pr, kind: popoverKind };
                    }
                } else if (canRestartAll) {
                    statusIcon.title = iconLabel;
                    statusIcon.addEventListener('click', async (event) => {
                        event.preventDefault();
                        event.stopPropagation();

                        // A full re-run restarts every job in the suite, so it
                        // both costs a lot of CI time and throws away results
                        // that are still valid. Ask before doing that.
                        const confirmed = window.confirm(
                            `Re-run ALL jobs of #${pr.id} (${pr.branch})?\n\n`
                            + 'This restarts every job in the run, including the ones that already passed.'
                        );
                        if (!confirmed) return;

                        statusIcon.querySelector('svg').classList.add('anim-rotate');
                        statusIcon.style.pointerEvents = 'none';
                        try {
                            const { triggered, total } = await rerunPrWorkflows(pr, false);
                            statusIcon.title = `Triggered ${triggered}/${total}`;
                            setTimeout(() => { statusIcon.title = iconLabel; }, 2000);
                        } catch (e) {
                            statusIcon.title = `Failed: ${e.message}`;
                        } finally {
                            statusIcon.querySelector('svg').classList.remove('anim-rotate');
                            statusIcon.style.pointerEvents = '';
                        }
                    });
                }

                statusWrap.appendChild(approvalBadge);
                statusWrap.appendChild(statusBadge);
                statusWrap.appendChild(statusIcon);
                iconDiv.appendChild(statusWrap);
            }

            row.appendChild(labelDiv);
            row.appendChild(iconDiv);
            list.appendChild(row);
        });

        root.appendChild(list);
        if (reopenPopover) openChecksPopover(reopenPopover.anchor, reopenPopover.pr, reopenPopover.kind);

        // ── Buttons ────────────────────────────────────────────────────────
        const btnRow = document.createElement('div');
        btnRow.className  = "d-flex mt-1";
        btnRow.style.gap  = "4px";

        const mkBtn = (label, mode) => {
            const b = document.createElement('button');
            b.className  = "btn btn-sm flex-1";
            b.type = 'button';
            b.textContent = label;
            b.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                copyToClipboard(mode, b);
            });
            return b;
        };

        btnRow.appendChild(mkBtn('Copy summary',  'summary'));
        btnRow.appendChild(mkBtn('Copy unmerged', 'unmerged'));
        root.appendChild(btnRow);
    }

    function renderLoadingListUI(message) {
        const root = document.getElementById('backport-ui-root');
        if (!root) return;

        root.innerHTML = "";

        const list = document.createElement('div');
        list.className = 'pb-1';

        const row = document.createElement('div');
        row.className = 'd-flex flex-items-center mb-2';

        const labelDiv = document.createElement('div');
        labelDiv.className = 'flex-auto min-width-0';

        const label = document.createElement('span');
        label.className = 'color-fg-muted';
        label.textContent = message;
        labelDiv.appendChild(label);

        const iconDiv = document.createElement('div');
        iconDiv.className = 'd-flex flex-items-center';
        iconDiv.innerHTML = OCTICONS.sync.replace('octicon-sync', 'octicon-sync anim-rotate');

        row.appendChild(labelDiv);
        row.appendChild(iconDiv);
        list.appendChild(row);
        root.appendChild(list);
    }

    function setRefreshButtonLoading(isLoading) {
        const refreshBtn = document.getElementById('backport-refresh-btn');
        if (!refreshBtn) return;

        refreshBtn.style.opacity = isLoading ? '0.4' : '';
        refreshBtn.style.pointerEvents = isLoading ? 'none' : '';

        const svg = refreshBtn.querySelector('svg');
        if (svg) svg.classList.toggle('anim-rotate', isLoading);
    }

    // =====================================================================
    // COPY: two modes
    //   summary  – everything (same as before)
    //   unmerged – only open PRs + missing entries (i.e., still pending work)
    // =====================================================================
    function copyToClipboard(mode, btn) {
        const titleElem = document.querySelector('.js-issue-title, .markdown-title');
        const title     = titleElem ? titleElem.innerText.trim() : 'PR';

        let items;
        if (mode === 'unmerged') {
            // Only open PRs (not yet merged or closed) — excludes missing entries
            items = backportData.filter(pr => pr.hasPR && !pr.merged && !pr.closed);
        } else {
            items = backportData;
        }

        if (items.length === 0) {
            if (btn) { btn.textContent = 'None!'; setTimeout(() => { btn.textContent = mode === 'unmerged' ? 'Copy unmerged' : 'Copy summary'; }, 1500); }
            return;
        }

        const lines = items.map(pr => {
            if (pr.missing) return `[MISSING] ${pr.branch}`;
            if (!pr.hasPR) return `[PENDING] ${pr.branch}`;
            if (pr.merged) return `[MERGED] ${pr.branch}: ${pr.url}`;
            if (pr.closed) return `[CLOSED] ${pr.branch}: ${pr.url}`;
            // Open PRs also carry approved/requested reviewers, e.g. "(1/2)".
            return `[${getOpenPrStatusLabel(pr.ciStatus)}] ${pr.branch} (${formatApprovalRatio(pr)}): ${pr.url}`;
        });

        const text = mode === 'unmerged'
            ? `${title}\n${lines.join('\n')}`
            : `${title}\n${lines.join('\n')}`;

        navigator.clipboard.writeText(text).then(() => {
            if (btn) {
                const orig = btn.textContent;
                btn.textContent = 'Copied!';
                setTimeout(() => { btn.textContent = orig; }, 1500);
            }
        });
    }

    // =====================================================================
    // UI injection
    // MutationObserver-based startup: fires the moment React renders the
    // sidebar and base-branch elements — no fixed-delay retry loops needed.
    // =====================================================================
    // Prefer GitHub's real sidebar-item container. The React pane
    // (#pr-conversation-sidebar) wraps it and re-renders, dropping foreign
    // children — both in the classic view and in the new Overview view.
    function getSidebarEl() {
        return document.querySelector('#partial-discussion-sidebar')
            || document.querySelector('[data-testid="sticky-sidebar"]')
            || document.querySelector('#pr-conversation-sidebar')
            || document.querySelector('.Layout-sidebar')
            || document.querySelector('[data-testid="sidebar"]');
    }
    let domObserver = null;
    let sidebarObserver = null;

    function clearSidebarObserver() {
        if (!sidebarObserver) return;
        sidebarObserver.disconnect();
        sidebarObserver = null;
    }

    function armSidebarObserver(sidebar) {
        clearSidebarObserver();
        if (!sidebar) return;

        sidebarObserver = new MutationObserver(() => {
            if (document.getElementById('backport-tracker-section')) return;
            if (!lastPrContext) return;

            needsSectionRestore = true;
            if (!isScanning) scheduleInitRetry(0);
        });

        sidebarObserver.observe(sidebar, { childList: true, subtree: true });
    }

    function maybeRestoreTrackerSection() {
        if (!needsSectionRestore) return;
        if (document.getElementById('backport-tracker-section')) {
            needsSectionRestore = false;
            return;
        }

        needsSectionRestore = false;
        if (!restoreMountedSection()) scheduleInitRetry(0);
    }

    // Re-attach the panel React detached (same node, listeners intact).
    function restoreMountedSection() {
        if (!mountedSection || !lastPrContext) return false;
        if (document.getElementById('backport-tracker-section')) return true;
        const sidebar = getSidebarEl();
        if (!sidebar) return false;
        sidebar.prepend(mountedSection);
        armSidebarObserver(sidebar);
        return true;
    }

    function armObserver() {
        if (domObserver) return;

        // Immediate check: if sidebar is already in the DOM, call init() now.
        // init() handles prContext detection (DOM, JSON, and hovercard fallback).
        if (getSidebarEl()) {
            scheduleInitRetry(0);
            return;
        }

        // Watch for the sidebar to appear, then hand off to init().
        // init() itself handles the prContext check (including hovercard fallback),
        // so we don't gate on getPrContext() here — that would block PRs whose
        // base-branch info only becomes available via the hovercard API.
        domObserver = new MutationObserver(() => {
            if (!getSidebarEl()) return;
            domObserver.disconnect();
            domObserver = null;
            scheduleInitRetry(0);
        });
        domObserver.observe(document.body, { childList: true, subtree: true });
    }

    async function init() {
        // Compare pathname only — ignore hash/query so GitHub SPA URL decorations
        // (e.g. #issuecomment-xxx, ?notification_referrer_id=...) don't trigger
        // a spurious section removal and rebuild (which causes the visible flash).
        const currentUrl = window.location.pathname;
        const urlChanged = currentUrl !== lastUrl;

        // Never re-attach the previous PR's panel after navigating away.
        if (isScanning) {
            if (!urlChanged) restoreMountedSection();
            return;
        }
        clearInitRetryTimer();

        if (urlChanged) {
            lastUrl = currentUrl; lastPrState = ""; lastPrContext = null; backportData = []; lastScanSettled = false;
            needsSectionRestore = false;
            hovercardFetched = false;
            clearInitRetryTimer();
            closeChecksPopover();
            // Tear down any pending observer from the previous page
            if (domObserver) { domObserver.disconnect(); domObserver = null; }
            clearSidebarObserver();
            const old = document.getElementById('backport-tracker-section');
            if (old) old.remove();
            mountedSection = null;
        }
        const sidebar = getSidebarEl();

        // Need a sidebar to prepend into — if not present yet, wait for it
        if (!sidebar) {
            armObserver();
            return;
        }

        if (!urlChanged && document.getElementById('backport-tracker-section')) {
            if (lastPrState === 'OPEN' && lastPrContext && !lastPrContext.isBackport) checkIfMainPrMerged();
            return;
        }

        let prContext = getPrContext();

        // DOM + JSON selectors failed to find base branch (e.g. GitHub's new React
        // UI no longer embeds baseRefName).  Fall back to the hovercard API which
        // always returns a compact HTML snippet with "{head} into {base}" branch text.
        if (!prContext && !hovercardFetched) {
            hovercardFetched = true;
            const rd = parseGithubUrl(window.location.href);
            if (rd) prContext = await getPrContextFromHovercard(rd.repo, rd.prNumber);
        }

        if (!prContext) {
            // Still null — let GitHub finish hydration and retry asynchronously.
            scheduleInitRetry(300);
            return;
        }
        lastPrContext = prContext;

        const shouldKeepRenderedList = !urlChanged && lastScanSettled && backportData.length > 0;

        const sidebarTitle = prContext.isBackport ? "Original PR" : "Backports";

        const section = document.createElement('div');
        section.id = 'backport-tracker-section';
        section.className = 'discussion-sidebar-item';
        section.setAttribute('data-backport-tracker', 'true');
        section.style.cssText = "border-bottom:1px solid var(--color-border-muted);padding-bottom:12px;margin-bottom:4px;";

        const heading = document.createElement('div');
        heading.className = "discussion-sidebar-heading text-bold mb-2 d-flex flex-items-center";

        heading.innerHTML = `${OCTICONS.branch} <span class="ml-1 flex-auto">${sidebarTitle}</span>`;

        const refreshBtn = document.createElement('button');
        refreshBtn.id = "backport-refresh-btn";
        refreshBtn.className = "btn-link color-fg-muted";
        refreshBtn.type = 'button';
        refreshBtn.style.cssText = "background:none;border:none;padding:0;cursor:pointer;line-height:0;";
        refreshBtn.setAttribute('title', 'Refresh');
        refreshBtn.innerHTML = OCTICONS.sync;   // no anim-rotate by default
        refreshBtn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            refreshScan(prContext);
        });
        heading.appendChild(refreshBtn);

        section.appendChild(heading);

        const uiRoot = document.createElement('div');
        uiRoot.id = "backport-ui-root";
        section.appendChild(uiRoot);
        sidebar.prepend(section);
        mountedSection = section;
        needsSectionRestore = false;
        armSidebarObserver(sidebar);

        if (shouldKeepRenderedList) {
            renderListUI();
        } else {
            renderLoadingListUI(prContext.isBackport ? 'Looking up original PR...' : 'Looking up backports...');
        }

        try {
            isScanning = true;
            lastScanSettled = false;
            await attemptAutoScan(0, prContext, { keepExistingUi: shouldKeepRenderedList });
            lastScanSettled = true;
        } finally {
            isScanning = false;
            maybeRestoreTrackerSection();
        }
    }

    // Refresh button handler: reset state and re-run the scan in-place
    // (no page reload, no DOM removal — just clear data and re-scan).
    // A silent refresh keeps the current rows on screen while it re-scans and
    // swaps in the new data at the end, so a background poll does not flicker.
    async function refreshScan(prContext, options = {}) {
        if (isScanning) return;

        const silent = options.silent === true;
        lastScanSettled = false;

        if (!silent) {
            backportData = [];
            lastPrState  = "";
            renderLoadingListUI(prContext.isBackport ? 'Looking up original PR...' : 'Looking up backports...');
        }

        try {
            isScanning = true;
            setRefreshButtonLoading(true);
            await attemptAutoScan(0, prContext, { keepExistingUi: silent });
            lastScanSettled = true;
        } finally {
            setRefreshButtonLoading(false);
            isScanning = false;
            maybeRestoreTrackerSection();
        }
    }

    async function checkIfMainPrMerged() {
        if (isScanning) return;
        try {
            isScanning = true;
            const domState = getMainPRStateFromDOM();
            if (!domState) return;

            if (domState === 'MERGED' && lastPrState !== 'MERGED') {
                if (DEBUG) console.log(`${PREFIX} Main PR dynamically merged! Restarting UI.`);
                const old = document.getElementById('backport-tracker-section');
                if (old) old.remove();
                lastPrState = 'MERGED';
                isScanning = false;
                init();
                return;
            }

            lastPrState = domState;
        } finally {
            isScanning = false;
        }
    }

    init();
    setInterval(() => {
        if (!shouldRunSafetyPoll()) return;
        // Switching between Overview and the classic view keeps the pathname
        // but swaps the sidebar, so still re-inject when the section is gone.
        if (lastPrContext && lastPrContext.isBackport && document.getElementById('backport-tracker-section')) return;
        init();
    }, 5000); // safety-net poll

    // React owns the sidebar in the Overview view and can replace it (with our
    // section) on any data update. Remount promptly instead of waiting for the
    // 5s safety poll; init() is a no-op when the section is present.
    setInterval(() => {
        if (!shouldRunSafetyPoll()) return;
        if (document.getElementById('backport-tracker-section')) return;
        if (window.location.pathname === lastUrl && restoreMountedSection()) return;
        init();
    }, 1000);

    // Re-scan while CI is still running so the rows settle on their own.
    // A scan costs several requests, so it only runs on a visible tab and
    // only while something is actually in flight.
    setInterval(() => {
        if (!shouldRunSafetyPoll()) return;
        if (isScanning || !lastPrContext) return;
        if (!document.getElementById('backport-tracker-section')) return;
        if (!hasRunningCi()) return;
        refreshScan(lastPrContext, { silent: true });
    }, RUNNING_POLL_MS);

    // Fast SPA navigation detection.
    // GitHub uses Turbo — these events fire when React renders new page content.
    // Debounce at 200 ms so multiple rapid events collapse into one init() call.
    //
    // NOTE: We intentionally do NOT patch history.pushState — GitHub calls it
    // repeatedly during page hydration (sometimes dozens of times), which would
    // cause the debounce to keep resetting and delay init() significantly.
    // turbo:load is the reliable "page is ready" signal for SPA navigation.
    let navTimer = null;
    const onNav = () => { clearTimeout(navTimer); navTimer = setTimeout(init, 200); };

    // Turbo events (GitHub's current SPA stack)
    document.addEventListener('turbo:render',  onNav);
    document.addEventListener('turbo:load',    onNav);

    // Legacy pjax (older GitHub versions still used in some paths)
    document.addEventListener('pjax:end',      onNav);

    // Browser back/forward
    window.addEventListener('popstate', onNav);
})();
