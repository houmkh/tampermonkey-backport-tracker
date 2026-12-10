# Backport Tracker Userscript — Features & Implementation Summary

File: `backport-tracker.user.js`
Environment: Tampermonkey, matching `https://github.com/*/*/pull/*`

---

## 1. Overall Behavior

Injects a **Backports** or **Original PR** section at the top of the GitHub PR sidebar, showing the backport status of the current PR, with one-click copy actions.

The section has two modes depending on whether the current page is a "main PR" or a "backport PR":

| Page type | Section title | Content shown |
|---|---|---|
| Main PR (merges into `next`/`main` etc.) | **Backports** | Status of all backport child PRs |
| Backport PR | **Original PR** | The original PR it was backported from |

---

## 2. Detecting a Backport PR

`isBackportPrCandidate({ title, headBranch, baseBranch })` treats a PR as a backport if any of the following holds:

1. The **PR title** contains `backport` (case-insensitive)
2. The **head branch** (source branch) name contains `backport`
3. The **base branch** (target branch) starts with `next/`, or equals `ai-master`

---

## 3. Backport PR Collection (Three Sources)

Candidates are collected from the current main PR page via three sources; only PRs that pass the backport detection above are accepted:

### Source 1: Comments
- Iterate all comment blocks, keep those whose content mentions `backport`
- Extract target branch names from "backport to X" / "backport PR for X" text patterns
- Collect all PR links in the comment, attached with a branch hint

### Source 2: Timeline events
- Iterate `mentioned this` / `referenced this` timeline events
- Only process events whose text contains `backport`
- Collect the PR links inside each event

### Source 3: Any PR link on the page whose visible text has a `[backport -> branch]` title
- Covers bot-posted links and collapsed timeline items that Source 2 misses

### Final filter
Each collected candidate is fetched to read its real title / head branch / base branch; only PRs passing `isBackportPrCandidate` enter the table.

### Fallback: GitHub PR search
In parallel, issue search requests against `/{repo}/pulls?q=is:pr {prNumber}` (one each for open/merged/closed) to catch backport PRs lost to paginated/collapsed timeline events. A second query searches the original PR's title (`is:pr "<title>" in:title`), which finds manually created backports — e.g. after an automated cherry-pick failure — that produced no cross-reference at all. Search results carry the candidate title, so title matching does not depend on a second fetch.

---

## 4. CI Status Classification

For each open backport PR, the `/page_data/status_checks` endpoint is queried, and `ciStatus` is set by the following priority:

| Priority | Condition | ciStatus | Meaning |
|---|---|---|---|
| 1 | Any non-manager check failed | `test_fail` | Tests failed |
| 2 | Any non-manager check still running | `pending` | Tests running |
| 3 | All non-manager checks done, a manager approval check exists and is not yet approved | `ma_pending` | Waiting for MA |
| 4 | All non-manager checks done, manager approval approved or no such check exists | `success` | All passed |

**Note**: manager approval states other than Approved (including `ACTION_REQUIRED`) all map to `ma_pending`, shown as `WAITING MA`. If no manager approval check exists at all, it is no longer misreported as pending; those checks are treated as passed along with the others.

---

## 5. Entry Priority (Multiple PRs for the Same Branch)

The same target branch can have several candidate PRs; `shouldReplaceBranchEntry` picks the best in this order:

1. **Title-matched direct backports first**: a candidate whose title, with the `[backport -> branch]` prefix stripped, equals the original PR title (`isDirectBackportTitle`) → wins immediately; unmatched candidates can never replace it, regardless of state rank or PR number
   - Scenario: a backport of a *different* PR (e.g. #26366 `[backport -> next/3.10.x.x] fix: ...anyOf...`) that mentions this PR in its body ("Depends on #25631") produces a timeline cross-reference; its title gets picked up as a branch source by `branchFromLink` and would steal the slot for that branch
2. Same PR (identical PR number) → allow overwrite (status backfill; fixes a bug where CLOSED entries never updated)
3. Higher state rank wins: `MERGED(3) > OPEN(2) > CLOSED(1)`
4. Same rank → larger (newer) PR number wins

Title matching rules (`stripBackportTitlePrefix` + `isDirectBackportTitle`):

- Strip a `[backport → branch]` / `[backport: branch]` / `[backport branch]` prefix from the candidate title, then compare with the original PR title
- Before comparing: drop trailing whitespace and a trailing PR number (`(#123)`), then trim + lowercase + collapse whitespace
- If either side lacks a `[backport...]` prefix, it is not a match (kept lenient, since the original PR title may not carry the prefix)

---

## 6. UI Rendering

Each backport PR is one row:

- Left: clickable link `#<number> <branch>`
- Right: status badge + icon:

| ciStatus | Icon | Color |
|---|---|---|
| `fetching` | `LOADING` + rotating sync icon | gray |
| `test_fail` | `FAIL` + ✕ | red |
| `ma_pending` | `WAITING MA` + shield | yellow |
| `success` | `PASS` + ✓ | green |
| `pending` | `RUNNING` + dot | yellow |
| `error` | `ERROR` + alert triangle | red |
| `closed` | faded ✕ | — |
| `merged` | Merged label + ✓ | purple/green |
| `missing` | Missing label | yellow border |

Two buttons at the bottom of the section:
- **Copy summary**: copies the status summary of all backport PRs
- **Copy unmerged**: copies only open PRs not yet merged or closed

Copy format:
```
{PR title}
[STATUS] branch: https://github.com/.../pull/...
```

Open PR status labels are uniformly: `FAIL` / `RUNNING` / `WAITING MA` / `PASS`.

---

## 7. Lifecycle & Stability Mechanisms

| Mechanism | Purpose |
|---|---|
| `MutationObserver` (domObserver) | Wait for the sidebar to appear before injecting the section; no fixed delays |
| `MutationObserver` (sidebarObserver) | Watch sidebar children; auto-restore the section after React re-renders |
| `needsSectionRestore` flag | Avoid double injection when the observer fires |
| `shouldKeepRenderedList` | Reuse the existing list on sidebar restore instead of resetting to loading |
| 5-second safety-net poll | Fallback detection of a dynamically merged main PR |
| Turbo/pjax/popstate events | Trigger a rescan on SPA route changes |
| hovercard fallback | When GitHub's React UI no longer embeds `baseRefName`, fetch branch info via the hovercard API |
| `hovercardFetched` flag | Prevent repeated hovercard requests while the URL is unchanged |
| `isScanning` lock | Prevent concurrent scans |
