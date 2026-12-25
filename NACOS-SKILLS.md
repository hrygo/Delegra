# Nacos Skills 接入

在 Delegra 服务端配置以下环境变量，重启服务生效。在 Discover Skills 通过 Namespace 下拉框选择 Nacos 服务账号可见的命名空间。浏览器按公司记住选择。切换后保留搜索词，重置分页和预览。其他公司的技能库保持原样。

| 变量 | 配置 |
| --- | --- |
| DELEGRA_NACOS_URL | API 根地址，例如 https://registry.example/nacos，省略 /v3 |
| DELEGRA_NACOS_NAMESPACE | 可选的默认命名空间 ID，未配置时选列表第一项 |
| DELEGRA_COMPANY_ID | 单企业 UUID，与员工开户共用。未设置时兼容 DELEGRA_NACOS_COMPANY_ID |
| DELEGRA_NACOS_USERNAME | 启用认证时使用的只读账号 |
| DELEGRA_NACOS_PASSWORD | 通过服务端密钥配置注入，与用户名成对配置 |

账号需要能访问 /v3/admin/core/namespace/list、查询技能列表、详情和下载指定版本。先在 Discover Skills 搜索已发布的技能，选择版本并预览，确认后安装到公司库。安装要求技能导入权限，替换还要求编辑权限。预览后若内容或本地版本改变，请重新预览。只支持单技能 UTF-8 文本包，SKILL.md 在根目录或技能同名目录内，含匹配的 name 和 description。限 500 个文件、单文件 2 MiB、总计 10 MiB，拒绝可执行脚本。

进入 Agent → Skills，搜索技能名并开启开关，等待自动保存。默认跟随公司安装版本。启用 Beta Skills 后可在已开启的技能行选择已安装的历史版本。Nacos 发布新版后需要主动预览并替换公司默认版本，替换会覆盖本地编辑。任务运行时使用 Delegra 的技能快照。
