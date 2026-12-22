# 发布

推一个 `v<版本号>` 标签，`.github/workflows/release.yml` 就会依次：跑完整 CI → 构建并冒烟测试安装包 → 发 npm → 推容器镜像 → 建 GitHub Release。版本号必须与 `package.json` 一致，更新日志里必须有同名的一节（`## 1.0.0`），缺一样都会停下。

## 第一次发布前

这几件事只有仓库和 npm 账号的主人能做：

1. **占住包名。** npm 上 `perimeter-agent` 还没有人用（`tna` 已被占用，命令仍叫 `tna`）。可信发布要求包已经存在，第一次得手动发：

   ```bash
   npm run build
   ```

   ```bash
   npm publish ./dist --access public
   ```

2. **登记可信发布者。** npmjs.com → 包的 Settings → Trusted Publisher → GitHub Actions，填仓库、工作流 `release.yml`、环境 `npm`。之后的发布不需要任何令牌，并自动带来源证明。
3. **建 GitHub 环境 `npm`**，按需要加审批人：发布会停在这里等人点头。

手动发过 1.0.0 之后，再推 `v1.0.0` 标签时 npm 那一步会因为版本已存在而失败。要么第一次手动发 `1.0.0-rc.1`（`--tag next`），登记好可信发布者再推 `v1.0.0`；要么接受这一次的 GitHub Release 与镜像由重跑剩余步骤补上。推荐前者。

## 每次发布

1. 改 `package.json` 的 `version`，在 `CHANGELOG.md` 顶部写这一版的变化。
2. 合并到默认分支，等 CI 通过。
3. 推标签：

   ```bash
   git tag v1.0.0 && git push origin v1.0.0
   ```

`1.1.0-beta.1` 这样的预发布版发到 npm 的 `next`，不影响 `latest`。

## 本地检查安装包

```bash
npm run build && node scripts/package-smoke.ts dist
```

会打出真实的 tgz、装进空目录、启动命令行并访问页面，约 20 秒。

## 撤回

npm 发布 72 小时内可以 `npm unpublish perimeter-agent@<版本>`，但版本号不能再用。更稳妥的是 `npm deprecate`，再发一个修复版。数据库只向前迁移：退回旧版前先还原升级前的备份。
