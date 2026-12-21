# geefox-templates
Community-contributed workflow templates for GeeFox

## 发布模板社区索引

在仓库的 **Settings → Pages** 中，将 **Source** 设为 **GitHub Actions**。合并模板到 `main` 后，**Publish template catalog** 会生成并发布 `index.json`。也可在 Actions 中手动运行该工作流。

索引包含当前主分支的提交 SHA、模板信息、首次合入主分支的日期，以及下载量。工作流会给每份不同内容的流程文件建立独立的 GitHub Release 附件，并合计同一模板历次发布的下载数。下载量每六小时同步一次。桌面端预览用仓库文件，点击「使用模板」才请求 Release 附件。

可在本地生成索引的元数据部分，检查目录和格式。

```sh
node scripts/publish-catalog.mjs --metadata-only
```

## 重复投稿检查

GeeFox 按流程内容识别重复投稿。首次投稿用流程指纹生成模板 ID。模板上架后，目录和 ID 固定，后续版本共享同一张社区卡片、链接和累计下载量。

## 更新自己的模板

在「模板社区 → 我的分享」找到已上架的模板，点击「更新模板」。可以只换封面、改简介或使用说明，也可以选择本地流程替换已发布的流程。在流程编排里点击「分享」会使用当前画布，包括尚未保存的编辑。GeeFox 会优先选中关联的模板；较早发布的模板可以从自己的模板列表选择。

点击「提交更新」后会生成审核 PR。版本号自动递增，合并后社区显示新版。若同一模板已有待审更新，GeeFox 会返回已有 PR。审核结束前，用户可以继续使用当前正式版。

手工更新请在原目录递增 `manifest.json` 的版本。流程内容变化时，请将清单的 `fingerprint` 更新为当前 `workflow.gflow.json` 的 GeeFox 指纹。合并检查根据首次上架 PR 或受理机器人记录的原投稿 Issue 核验 GitHub 账号 ID。该检查也会验证不同模板的流程指纹是否重复。

将 **Check duplicate workflows** 设为 `main` 的必需状态检查，并要求分支在合并前与 `main` 同步，或启用合并队列。检查会重新计算待合并版本中所有流程的指纹，包括手工提交的模板。发现相同流程时，检查会列出两个目录并阻止合并。

本地可用 `node scripts/check-workflow-duplicates.mjs HEAD` 验证已提交的模板。

## 桌面端投稿受理

启用仓库的 Issues 和 GitHub Actions，将投稿工作流及 `scripts/` 内的受理程序合并到默认分支。工作流使用仓库的短期令牌核验模板、保存投稿记录，并以 GitHub Actions 机器人的身份向 Issue 写回结果。

要让同仓审核 PR 自动运行现有必需检查，可安装专用 GitHub App。

1. 创建组织的 GitHub App，仓库权限选 **Pull requests → Read and write**，保留默认的 **Metadata → Read-only**。将 App 仅安装到模板仓库，生成一把私钥。
2. 在模板仓库 **Settings → Environments** 创建 `geefox-template-review`。其 **Deployment branches and tags** 选择 **Selected branches and tags**，添加类型为 **Branch** 的默认分支 `main`。在环境的 **Environment secrets** 中以 `GEEFOX_REVIEW_APP_PRIVATE_KEY` 保存完整 PEM 私钥。该环境只用于读取配置，投稿任务不创建部署记录。
3. 在模板仓库 **Settings → Secrets and variables → Actions → Variables** 新建仓库变量 `GEEFOX_REVIEW_APP_ID`，填写该 App 的数字 **App ID**。完成环境和私钥配置后再启用此变量。

受理程序只在默认分支运行，使用安装令牌创建新的同仓审核 PR。若签发安装令牌失败，会向投稿 Issue 写回权限错误，可在修复配置后重试。没有启用专用 App 时，由仓库自带的机器人创建审核 PR，此模式需要组织与仓库的 **Settings → Actions → General → Workflow permissions** 允许 **Allow GitHub Actions to create and approve pull requests**。

用户从 GeeFox 投稿时，桌面端将模板快照保存在用户的公开 fork，并创建一条投稿 Issue。GitHub 确认收到后即可退出 GeeFox。受理程序核验作者、fork、流程指纹和完整差异，按指纹认领首位投稿者，并将已核验的模板文件复制到基于主仓库 `main` 的审核分支。机器人从该分支创建一份 PR，标明投稿者，随后在 Issue 中返回 PR 链接。重复投稿会收到已有 PR 的链接。已经上架的旧模板如果由直接提交加入，会返回模板目录链接。

此前由用户 fork 创建的 PR 继续使用原投稿记录。仓库变量 `GEEFOX_AUTOMATIC_TEMPLATE_PRS=false` 可显式选用旧的桌面端创建方式。在该模式下，若机器人无法从个人 fork 创建 PR，投稿者可打开 GeeFox，使用原账号继续处理。

受理结果以评论写回投稿 Issue，然后关闭 Issue。遇到临时错误，桌面端重试时会由投稿者在原 Issue 留下重试标记，工作流按原 Issue 和已有 PR 恢复。维护者也可在 **Actions → Receive template submission → Run workflow** 填入原 Issue 编号重新执行，或重新打开原 Issue。

审核 PR 合并或关闭后，GitHub Actions 会核对原投稿记录，并清理模板仓库中对应的 `geefox-review-*` 审核分支和 `geefox-community-*` 查重认领分支。仍有打开的 PR 使用分支，或分支已有新提交时，工作流会保留它。投稿 Issue 和 PR 链接会继续用于「我的分享」和重复投稿检查。

维护者可在 **Actions → Sync template review status → Run workflow** 输入 PR 编号。默认仅预览待删除分支，确认后可关闭 **dry_run** 再运行。此工作流的写入权限限于模板仓库。

手工提交的 PR 也会查重。若整个 PR 只新增重复模板，机器人会留言指向已有投稿并关闭 PR。若还包含其他变更，机器人会标出重复模板，供作者移除后继续审核。

使用仓库自带 `GITHUB_TOKEN` 创建 PR 时，有写权限的维护者需在 PR 页面点击 **Approve workflows to run** 才能启动其 PR 工作流。使用上述专用 App 创建 PR 时，GitHub 会直接触发原有查重工作流，模板仍由维护者审核合并。[GitHub 令牌触发工作流的说明](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)

## 搭建第三方模板社区

GeeFox Desktop 支持直接接入任意公开的 GitHub 模板社区仓库（包括 Fork 本仓库或新建的空白仓库），用户授权一次 GitHub 账号即可跨社区源浏览、下载、分享与更新模板，无需单独申请 OAuth App 或填写 PAT。

- 中文详细指南：[docs/self-host-community.md](docs/self-host-community.md)
- English Guide: [docs/self-host-community.en.md](docs/self-host-community.en.md)
- 配置文件与精简工作流模板：[docs/community.example.json](docs/community.example.json)、[docs/workflows/](docs/workflows/)
