# tools

## build-single.mjs

把「单文件版 index.html」（一个 HTML 里装着全部样式和脚本的开发版）拆成本仓库根目录的
`index.html` + `app.css` + `app.js`，并同时生成一个把全部资源内联的 Worker 单文件。

```bash
# 源文件默认为 ../index.html，也就是「单文件版」；在本仓库里根目录的 index.html 是外壳，不能当源用
SRC=/path/to/单文件版.html node tools/build-single.mjs
```

它依赖源文件里的三个固定标记，缺一个就会报错退出：

- `<style>` 块里的 `@boot-css-start` / `@boot-css-end`（启动页样式会被单独抽出来内联进外壳）
- `<script type="text/plain" id="appSrc">` 包住主程序
- 主程序里的 `const APP_BUILD = '...';`（会被替换成构建时间戳，前端据此判断要不要提示更新）

只在你要重新拆分单文件版时才需要它；单纯部署本项目不需要跑任何构建。
