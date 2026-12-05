import { formatUiText } from '../../interaction/locales/format';
import type { Localized } from '../../interaction/uiLanguage';

export const configText = {
	checkSetting: ['Check {label}.', '请检查{label}。', '請檢查{label}。'],
	headers: ['the request headers', '请求头', '請求標頭'],
	invalidHeader: ['The request header name or value is invalid.', '请求头名称或内容无效。', '請求標頭名稱或內容無效。'],
	invalidHeaderReference: ['A request header references an invalid environment variable name.', '请求头引用的环境变量名称无效。', '請求標頭引用的環境變數名稱無效。'],
	duplicateHeader: ['The request header names must be unique.', '请求头名称重复。', '請求標頭名稱重複。'],
	address: ['the server address', '服务器地址', '伺服器位址'],
	invalidAddress: ['Enter a valid HTTPS address. Loopback addresses can use HTTP.', '请输入有效的 HTTPS 地址。本机回环地址允许 HTTP。', '請輸入有效的 HTTPS 位址。本機回環位址允許 HTTP。'],
	invalidCredential: ['The sign-in credential format is invalid.', '登录凭据格式无效。', '登入憑證格式無效。'],
	invalidKeychainName: ['The keychain name is invalid.', '钥匙串名称无效。', '鑰匙圈名稱無效。'],
	name: ['the server name', '服务器名称', '伺服器名稱'],
	missingName: ['Enter a server name.', '请输入服务器名称。', '請輸入伺服器名稱。'],
	invalidConnection: ['The connection type is invalid.', '连接类型无效。', '連線類型無效。'],
	required: ['the required-server setting', '必需服务设置', '必要服務設定'],
	description: ['the server description', '服务器说明', '伺服器說明'],
	tags: ['the tags', '标签', '標籤'],
	startupTimeout: ['the connection timeout', '连接等待时间', '連線等待時間'],
	toolTimeout: ['the tool timeout', '工具等待时间', '工具等待時間'],
	enabledTools: ['the allowed tools', '允许的工具', '允許的工具'],
	disabledTools: ['the disabled tools', '停用的工具', '停用的工具'],
	secretKey: ['the credential storage identifier', '凭据存储标识', '憑證儲存識別碼'],
	command: ['the startup command', '启动命令', '啟動命令'],
	missingCommand: ['Enter a startup command.', '请输入启动命令。', '請輸入啟動命令。'],
	environment: ['the environment variables', '环境变量', '環境變數'],
	invalidEnvironment: ['An environment variable name or value is invalid.', '环境变量名称或内容无效。', '環境變數名稱或內容無效。'],
	environmentKeychain: ['the environment variable keychain entries', '环境变量钥匙串', '環境變數鑰匙圈項目'],
	invalidEnvironmentName: ['An environment variable name is invalid.', '环境变量名称无效。', '環境變數名稱無效。'],
	args: ['the command arguments', '命令参数', '命令參數'],
	argumentKeychain: ['the command argument keychain entries', '命令参数钥匙串', '命令參數鑰匙圈項目'],
	invalidArgumentKeychain: ['A keychain entry points to an invalid command argument position.', '命令参数钥匙串位置无效。', '命令參數鑰匙圈位置無效。'],
	workingDirectory: ['the working directory', '工作目录', '工作目錄'],
	environmentName: ['the environment variable names', '环境变量名称', '環境變數名稱'],
	privateAddressMismatch: ['The private address does not match the server address.', '私密地址与服务器地址不一致。', '私密位址與伺服器位址不一致。'],
	tokenEnvironment: ['the environment variable for the token', '令牌引用的环境变量', '權杖引用的環境變數'],
	invalidTokenEnvironment: ['The environment variable name for the token is invalid.', '令牌引用的环境变量名称无效。', '權杖引用的環境變數名稱無效。'],
	clientId: ['the sign-in client ID', '登录客户端 ID', '登入用戶端 ID'],
	missingClientId: ['Enter the client ID when using a client secret.', '使用客户端密钥时也需要填写客户端 ID。', '使用用戶端密鑰時也需要填寫用戶端 ID。'],
	multipleAuthentication: ['Choose only one authentication method for the server.', '服务器只能选择一种身份验证方式。', '伺服器只能選擇一種身分驗證方式。'],
	scopes: ['the sign-in permission scopes', '登录权限范围', '登入權限範圍'],
	callbackPort: ['the sign-in callback port', '登录回调端口', '登入回呼連接埠'],
	unsupportedConnection: ['This connection type is unsupported.', '连接类型不受支持。', '不支援此連線類型。'],
	ambiguousConnection: ['Provide either a command or a server address.', '请只提供命令或服务器地址中的一项。', '請只提供命令或伺服器位址中的一項。'],
	remoteExecution: ['This server requires a remote execution environment.', '此服务器需要远程执行环境。', '此伺服器需要遠端執行環境。'],
	environmentSource: ['the environment variable source', '环境变量来源', '環境變數來源'],
	invalidToml: ['Could not read the Codex TOML configuration.', '无法读取 Codex 的 TOML 配置。', '無法讀取 Codex 的 TOML 設定。'],
	invalidJson: ['Could not read the JSON configuration.', '无法读取 JSON 配置。', '無法讀取 JSON 設定。'],
	noConfiguration: ['No server configuration found.', '找不到服务器配置。', '找不到伺服器設定。'],
	invalidSettings: ['The server configuration must contain a group of settings.', '服务器配置应为一组设置。', '伺服器設定應為一組設定。'],
	duplicateServer: ['A server with the same name exists and this entry was skipped.', '已存在同名服务器，已跳过。', '已存在同名伺服器，已略過。'],
	skippedSettings: ['{name}: These settings were not imported ({fields}).', '{name}：这些设置未导入（{fields}）。', '{name}：這些設定未匯入（{fields}）。'],
	settingSeparator: [', ', '、', '、'],
	serverIssue: ['{name}: {reason}', '{name}：{reason}', '{name}：{reason}'],
	invalidConfiguration: ['The server configuration is invalid.', '服务器配置无效。', '伺服器設定無效。'],
} satisfies Record<string, Localized<string>>;


const connectionMessages = {
	cancelled: ['The MCP operation was cancelled.', 'MCP 操作已取消。', 'MCP 操作已取消。'],
	removed: ['The MCP server was removed.', 'MCP 服务器已移除。', 'MCP 伺服器已移除。'],
	closed: ['The MCP connection was closed.', 'MCP 连接已关闭。', 'MCP 連線已關閉。'],
	configuration: ['Could not read the MCP connection settings.', '无法读取 MCP 连接配置。', '無法讀取 MCP 連線設定。'],
	localApproval: ['Review the command in Settings and enable this local server on this device.', '请在设置中核对命令，并在此设备启用这项本地服务。', '請在設定中核對命令，並在此裝置上啟用這項本機服務。'],
	disabled: ['MCP was shut down.', 'MCP 已关闭。', 'MCP 已關閉。'],
	duplicate: ['An MCP server with the same name already exists.', '已有同名的 MCP 服务器。', '已有同名的 MCP 伺服器。'],
	changed: ['The server settings changed. Review them again.', '服务器配置已变化，请重新核对。', '伺服器設定已變更，請重新核對。'],
	readOnlyMarkChanged: ['The MCP tool changed or cannot be treated as read-only. Review the tool again.', 'MCP 工具已变化或不能手动标记为只读，请重新核对。', 'MCP 工具已變更或無法手動標記為唯讀，請重新核對。'],
	https: ['Remote MCP servers require HTTPS. Update the server address.', '远程 MCP 服务需要 HTTPS。请先修改服务器地址。', '遠端 MCP 服務需要 HTTPS。請先修改伺服器位址。'],
	threshold: ['The loading threshold must be a positive integer.', '加载阈值必须是正整数。', '載入閾值必須是正整數。'],
	enableRemote: ['Enable the remote MCP server first.', '请先启用远程 MCP 服务器。', '請先啟用遠端 MCP 伺服器。'],
	incompleteSignIn: ['MCP sign-in did not complete.', 'MCP 登录未完成。', 'MCP 登入未完成。'],
	missingSecrets: ['An MCP keychain entry is missing or empty. Select it again in the server settings.', 'MCP 需要的钥匙串条目已缺失或为空。请在服务器设置中重新选择。', 'MCP 所需的鑰匙圈項目缺失或為空。請在伺服器設定中重新選擇。'],
	promptUnavailable: ['This MCP server is disconnected or offers no prompt templates.', '此 MCP 服务尚未连接或不提供提示模板。', '此 MCP 服務尚未連線或不提供提示範本。'],
} satisfies Record<string, Localized<string>>;

const connectionCopyByOriginal = new Map(Object.values(connectionMessages).map(copy => [copy[1], copy]));

type McpCopyReader = (copy: Localized<string>) => string;
export const simplifiedConfigText: McpCopyReader = copy => copy[1];

export class McpConfigError extends Error {
	constructor(private readonly copy: Localized<string>, private readonly label?: Localized<string>) {
		super(label ? formatUiText(copy[1], { label: label[1] }) : copy[1]);
	}

	display(read: McpCopyReader): string {
		return this.label ? formatUiText(read(this.copy), { label: read(this.label) }) : read(this.copy);
	}
}

export function displayMcpConfigError(cause: unknown, read: McpCopyReader): string {
	if (cause instanceof McpConfigError) return cause.display(read);
	const message = cause instanceof Error ? cause.message : String(cause);
	const copy = connectionCopyByOriginal.get(message);
	return copy ? read(copy) : message;
}
