# geefox-templates
Community-contributed workflow templates for GeeFox

## 发布模板社区索引

在仓库的 **Settings → Pages** 中，将 **Source** 设为 **GitHub Actions**。合并模板到 `main` 后，**Publish template catalog** 会生成并发布 `index.json`。也可在 Actions 中手动运行该工作流。

索引包含当前主分支的提交 SHA、模板信息、首次合入主分支的日期，以及下载量。工作流会给每份不同内容的流程文件建立独立的 GitHub Release 附件，并合计同一模板历次发布的下载数。下载量每六小时同步一次。桌面端预览用仓库文件，点击「使用模板」才请求 Release 附件。

可在本地生成索引的元数据部分，检查目录和格式。

```sh
node scripts/publish-catalog.mjs --metadata-only
```
