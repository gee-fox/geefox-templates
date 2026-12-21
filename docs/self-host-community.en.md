# Self-Hosting a GeeFox Template Community

GeeFox Desktop supports any **public** GitHub repository as a template community source. You can **fork this official repository** or start from a **clean empty repository**.

> **Zero OAuth setup required**: Users authorize GitHub once inside GeeFox Desktop (`public_repo` scope). That authorization works across the official community and every public third-party community—no separate OAuth App or Personal Access Token (PAT) is needed.

---

## 1. Choose How to Create the Repository

### Option A: Fork This Official Repository (Recommended)

1. Click **Fork** on this repository, choose your personal account or GitHub Organization, and keep visibility set to **Public**.
2. (Recommended) Open the **Actions** tab in your fork and click **Enable workflows** (GitHub disables Actions on forks by default).
   - The built-in **Publish template catalog** (`publish-templates.yml`) and **Check duplicate workflows** (`check-template-duplicates.yml`) workflows have no hardcoded repository names and work out of the box.
3. (Recommended) Open **Settings → Pages**, set **Source** to **GitHub Actions**, and run **Publish template catalog** once. Your index URL will be:
   ```
   https://<owner>.github.io/<repo>/index.json
   ```
4. (Optional) Add a root `community.json` (see below) and remove any official templates under `templates/` that you do not need.

### Option B: Create a Clean Repository

1. Create a new **Public** GitHub repository (for example, `my-org/geefox-templates`) with default branch `main`.
2. Add the following files:
   - `templates/.gitkeep`
   - `community.json` (see [`community.example.json`](./community.example.json))
   - `.github/workflows/build-index.yml` (see [`workflows/build-index.yml`](./workflows/build-index.yml))
   - `.github/workflows/validate-pr.yml` (see [`workflows/validate-pr.yml`](./workflows/validate-pr.yml))
3. Open **Settings → Pages** and set **Source** to **GitHub Actions**.

> Even without GitHub Pages or Actions, GeeFox Desktop automatically falls back to reading, downloading, sharing, and updating templates via the GitHub API. Enabling Pages provides fast cached loading and avoids anonymous API rate limits.

---

## 2. Optional `community.json`

Add a `community.json` file at the repository root (see [`community.example.json`](./community.example.json)). Both `scripts/publish-catalog.mjs` and GeeFox Desktop automatically read it to display your community name, description, and preferred publish mode:

```json
{
  "schemaVersion": 1,
  "name": "My GeeFox Template Community",
  "description": "Shared GeeFox workflow templates for our team and community",
  "homepage": "https://github.com/<owner>/<repo>",
  "defaultPublishMode": "pr"
}
```

---

## 3. Repository Directory Protocol

Each template lives under `templates/<templateId>/`:

```text
templates/
└── <templateId>/
    ├── manifest.json         # required, max 8 KB
    ├── workflow.gflow.json   # required, max 2 MB, gflow v1.0
    ├── README.md             # required, max 48 KB
    └── icon.webp / icon.png  # optional, max 256 KB
```

---

## 4. Permissions & Publish Modes

| Account Access | Submit PR (default) | Direct Push to Main |
|---|---|---|
| **Read-only user** | Automatically forks → pushes branch → opens cross-fork PR (or uses the intake bot if enabled in your fork) | Disabled |
| **Write access (Owner / Collaborator / Maintainer)** | Creates branch in target repo → opens same-repo PR | Commits directly to default branch (`force: false`; falls back with one click to PR if branch protection is enabled) |

---

## 5. Connect in GeeFox Desktop

1. Open **Template Community** in GeeFox Desktop.
2. Click **Sources** (or select **Manage sources…** in the source switcher dropdown).
3. Click **Add source**, paste `owner/repo` or the GitHub URL, and click **Inspect repo**.
4. Choose the default publish mode (**Submit PR** or **Push to main branch**) and click **Add & switch**.
5. Switch communities anytime from the top dropdown. In **Share as Template**, the active target community is always displayed at the top to prevent accidental cross-posting.
