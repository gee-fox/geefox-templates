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

GeeFox 按公开流程内容识别重复投稿。更换模板名称、简介、使用说明、图标或本地流程 ID，仍会匹配原有稿件，可在原目录直接更新。手工修改流程主体时，`template-<64 位指纹>` 目录名和清单中的 `id` 应改用新指纹，旧 UUID 模板仍可在原目录更新。

将 **Check duplicate workflows** 设为 `main` 的必需状态检查，并要求分支在合并前与 `main` 同步，或启用合并队列。检查会重新计算待合并版本中所有流程的指纹，包括手工提交的模板。发现相同流程时，检查会列出两个目录并阻止合并。

本地可用 `node scripts/check-workflow-duplicates.mjs HEAD` 验证已提交的模板。

## 桌面端投稿受理

启用仓库的 Issues 和 GitHub Actions，将 `.github/workflows/template-submission.yml` 与 `scripts/` 内的受理程序一起合并到默认分支。若要由机器人直接创建 PR，在组织及仓库的 **Settings → Actions → General → Workflow permissions** 允许 **Allow GitHub Actions to create and approve pull requests**。工作流使用 GitHub 的短期令牌，在模板仓库写入受理记录和 Issue 评论。

用户从 GeeFox 投稿时，桌面端将模板快照保存在用户的公开 fork，并创建一条投稿 Issue。GitHub 确认收到后即可退出 GeeFox。受理程序核验作者、fork、流程指纹和完整差异，按指纹认领首位投稿者，并将已核验的模板文件复制到基于主仓库 `main` 的审核分支。机器人从该分支创建一份 PR，标明投稿者，随后在 Issue 中返回 PR 链接。重复投稿会收到已有 PR 的链接。已经上架的旧模板如果由直接提交加入，会返回模板目录链接。

此前由用户 fork 创建的 PR 继续使用原投稿记录。仓库变量 `GEEFOX_AUTOMATIC_TEMPLATE_PRS=false` 可显式选用旧的桌面端创建方式。在该模式下，若机器人无法从个人 fork 创建 PR，投稿者可打开 GeeFox，使用原账号继续处理。

受理结果以评论写回投稿 Issue，然后关闭 Issue。遇到临时错误，桌面端重试时会由投稿者在原 Issue 留下重试标记，工作流按原 Issue 和已有 PR 恢复。维护者也可在 **Actions → Receive template submission → Run workflow** 填入原 Issue 编号重新执行，或重新打开原 Issue。

手工提交的 PR 也会查重。若整个 PR 只新增重复模板，机器人会留言指向已有投稿并关闭 PR。若还包含其他变更，机器人会标出重复模板，供作者移除后继续审核。

由 GitHub Actions 创建的 PR 可能需要有写权限的维护者在 PR 页面点击 **Approve workflows to run**，随后必需的查重检查才会运行。[GitHub 令牌触发工作流的说明](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)
