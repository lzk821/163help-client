# 客户端组件发布手册（Docker + GHCR + VPS）

本文档面向需要发布或更新「Docker 常驻客户端组件」的开发者与运维。

## 一、总体发布流程

```text
改完代码
   │
   ▼
push 到 main（可选：先在本地验证）
   │
   ▼
打 tag：git tag docker-v5.1 && git push origin docker-v5.1
   │
   ▼
GitHub Actions 自动构建 → 推送到 GHCR
（ghcr.io/y08lin4/163help-client/docker-client）
   │
   ▼
VPS 上运行 vps-setup.sh（首次） 或 执行升级命令（更新）
```

### 分步说明

1. **改完代码**：修改客户端代码 / Dockerfile / docker-compose.example.yml 后自测无误。
2. **push**：提交并推送到远端 `main` 分支。
3. **打 tag**（关键触发点）：

   ```bash
   # 每次发布递增版本号 X
   git tag docker-v5.1          # 例如 docker-v5.1
   git push origin docker-v5.1  # 推送 tag 即触发构建
   ```

   > 只需推 tag，无需单独的 release。tag 名必须匹配 `docker-v5*`（见 `.github/workflows/docker.yml`）。

4. **Actions 自动构建推 GHCR**：工作流 `Build and push docker client` 会被自动触发，完成：
   - 检出源码 → 登录 GHCR → 以仓库根为 context、按 `apps/docker/Dockerfile` 构建 v5 源码
   - 推两个标签：`latest` 和 `docker-v5.1`
   - 复用构建缓存（type=gha），未变化的镜像层不重复构建

   可在仓库 **Actions** 页查看构建进度与结果。

5. **VPS 部署**：
   - **首次部署**：运行 `client-docker/scripts/vps-setup.sh`（见下文）
   - **后续升级**：执行升级命令（见下文「升级」）

### 升级（后续版本更新）

```bash
docker pull ghcr.io/y08lin4/163help-client/docker-client:latest
docker rm -f 163music-docker-client
docker run -d \
    --name 163music-docker-client \
    --restart unless-stopped \
    --memory 1g \
    -e UI_PASSWORD='你的密码' \
    -e TZ=Asia/Shanghai \
    -p 13000:3000 \
    -v /opt/163music-docker/data:/data \
    ghcr.io/y08lin4/163help-client/docker-client:latest
```

> 数据卷 `/opt/163music-docker/data:/data` 保持不变，升级不会丢失数据。

---

## 二、VPS 首次部署（vps-setup.sh）

```bash
# 1. 赋予执行权限
chmod +x client-docker/scripts/vps-setup.sh

# 2a. 环境变量运行（可完全无交互；国内可加 IMAGE_SOURCE=cdn）
UI_PASSWORD='你的密码' ./vps-setup.sh

# 2b. 或直接运行（脚本会交互询问 UI_PASSWORD）
sudo ./vps-setup.sh
```

脚本会依次完成：

1. 检测 Docker Engine 与端口占用（冲突自动顺延）
2. 创建数据目录（交互输入，默认 `./data`）
3. 按镜像通道拉取：GHCR 匿名拉取，失败自动切 CDN；CDN 通道强制校验 `.sha256`，失败即中止
4. `docker run` 启动容器并以日志「管理端 http」探活（最多 90s）
5. 打印管理端地址与后续升级命令

### 运行参数约定

| 项 | 值 |
| --- | --- |
| 镜像 | `ghcr.io/y08lin4/163help-client/docker-client:latest` |
| 环境变量 | `UI_PASSWORD`（必填）、`TZ=Asia/Shanghai` |
| 端口 | `-p 13000:3000` |
| 数据卷 | `-v /opt/163music-docker/data:/data` |
| 自启 | `--restart unless-stopped` |
| 内存限制 | `--memory 1g` |

---

## 三、GHCR 公开镜像与推送权限

- **镜像地址**：`ghcr.io/y08lin4/163help-client/docker-client`（公开，匿名可拉取，**无需 PAT**）
- **CI 推送**：`.github/workflows/docker.yml` 用 `GITHUB_TOKEN` 登录、`packages: write` 权限推送。
  若构建日志出现 `denied: permission_denied: write_package`，这是**仓库/包的权限问题，不是 Dockerfile 问题**：
  检查包设置里的 *Actions* 仓库访问、仓库 Actions 的 workflow 写包权限，或先用有 `write:packages` 的 PAT 登录推送一次以创建包。
  推送成功前 `latest` 仍是旧镜像；站点 CDN 通道可作为替代。
- **CDN 通道**：`IMAGE_SOURCE=cdn` 下载 `163music-docker-client-latest.tar.gz`，强制校验 `.sha256` 通过后导入，
  适合 GHCR 不可达或新镜像尚未推送成功的场景。

---

## 四、服务端 .env 需要同步的事项清单（给运维）

> 客户端组件发布时，服务端 `.env` 可能也需要同步调整。**请逐项核对：**

- [ ] **`LATEST_VERSION` 升到 `5.1`** —— 客户端升级到新版本后，务必把服务端 `.env` 的 `LATEST_VERSION` 更新为 `5.1`，确保新旧客户端版本校验一致。
- [ ] **CORS 新头** —— 如有新增的 CORS 相关响应头，**由服务端代码自动生效**，无需手动改 `.env`，但需确认服务端已重启以加载最新代码。
- [ ] **`MIN_SUPPORTED_VERSION` 不动** —— 本次发布**不修改** `MIN_SUPPORTED_VERSION`，保持原值，避免误伤仍在使用旧版客户端的用户。

> 以上为提醒清单，具体以本次发布的实际改动为准。改动后记得重启服务端使其生效。

---

## 五、附录：常用命令速查

```bash
# 构建缓存说明：workflow 使用 type=gha 缓存，重复构建复用未变化层，节省大镜像（约 1.3GB）的构建时间
# 手动触发构建：仓库 Actions → Build and push docker client → Run workflow
# 查看最新可用 tag：git tag | grep '^docker-v' | sort -V
```
