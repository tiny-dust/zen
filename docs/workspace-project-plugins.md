# 工作区项目检测插件

工作区管理会异步遍历绑定目录，不限制嵌套深度；忽略 `.git`、`node_modules`、`dist`、`build`、`target`、虚拟环境和缓存目录，也不会跟随符号链接。单次扫描安全上限为 15000 个目录；若仍有未扫描目录，界面会明确提示，可缩小或拆分工作区再刷新。识别结果对该工作区所有会话可见。服务进程、端口、消费者和验证保护仍由共享服务管理器维护。

内置检测器包括 Vue + Vite、Nuxt、Vite、Node.js、Spring Boot（Maven / Gradle）和 Python。`package.json` 中的全部 scripts 都会列出；脚本名含命令行特殊字符时只展示，不提供一键启动。普通脚本可从项目条目启动，已运行服务会显示端口，并能在下方服务列表查看消费者及输出。

## 创建插件

在工作区管理的“服务”页，展开“创建插件”，填写 ID、名称、语言、框架、图标、标记文件，可选依赖名和命令。命令每行写 `名称=命令`。也可将下面的 JSON 文件放在用户目录的 `.vela/plugins/workspace-projects/` 下（Windows 为用户主目录中的同名目录），重启或刷新工作区：

```json
{
  "id": "go-service",
  "name": "Go service",
  "language": "Go",
  "framework": "Go",
  "icon": "code",
  "markers": ["go.mod"],
  "commands": [
    { "name": "run", "command": "go run ." }
  ]
}
```

检测插件只有声明数据，不执行插件代码。`markers` 是项目目录中的文件名，`dependencies` 可用于匹配 `package.json` 依赖或 Spring Boot 构建文件。自定义命令只接受单条命令及普通参数，不接受重定向、管道、分号、命令替换或换行。插件命令可写 `名称:端口=命令`；JSON 中可使用 `port` 数字字段。

精确识别的 Spring Boot Maven/Gradle `run` 和 FastAPI/Uvicorn 命令会作为可共享开发服务；进程端口归属仍由服务管理器验证。Spring Boot 从静态 `application.properties` / `application.yml` / `application.yaml` 读取 `server.port`；Vite/Nuxt 从启动脚本和静态配置读取端口。无法确定时不报告默认端口，可在启动行填写实际监听端口。普通 Python 入口、其他 package scripts 和自定义插件命令启动时会询问源码访问方式：保守启动会占用写入协调权，不能跨会话复用；只有用户检查命令及其启动代码、明确确认只读并填写监听端口后，才保存为可共享服务。应用代码本身仍可能写文件，确认应基于实际项目。可在服务配置中停止实例并删除定义以撤销这项声明。

同一服务由另一个活动会话使用时，启动请求会提示复用或在新端口启动。新端口自动处理 Vite、Vue + Vite、Nuxt、Spring Boot Maven/Gradle 和 FastAPI/Uvicorn 的已识别开发命令。不同分支的新端口启动会优先使用该会话已有的独立工作树或隔离副本，并核对副本实际分支；没有可用副本时明确拒绝，绝不切换仍被其他会话使用的源目录。自动文件隔离的回迁基于源分支，不能为了启动另一分支的服务而临时切分支，否则可能把整棵分支代码回迁到源分支。旧会话结束后的源目录切换会先检查未提交文件和等待回迁的改动。
