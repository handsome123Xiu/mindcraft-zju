# 上游任务实验镜像

[Tasks.Dockerfile](Tasks.Dockerfile) 是保留的上游 MineCollab 实验环境定义。常规本机启动见[根目录 README](../README.md)；常规容器部署入口仍是根目录的 `Dockerfile` 和 `docker-compose.yml`。

此实验 Dockerfile 使用 Node.js 18，并从上游仓库克隆源码，构建的不是当前目录里的改进版源码。它还需要额外下载的 `server_data.zip`；该文件不包含在本仓库中。此流程未在当前整理版本中重新验证。

如需研究上游实验环境，将 `server_data.zip` 放到仓库根目录，再从仓库根目录执行：

```sh
docker build -f docker/Tasks.Dockerfile -t mindcraft-tasks .
```

末尾的 `.` 指定仓库根目录为构建上下文，供 `COPY ./server_data.zip` 使用。更多实验背景见 [MineCollab 说明](../docs/upstream/minecollab.md)。
