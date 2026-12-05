import { formatUiText, selectUiText, type Localized } from '../uiLanguage';

const diagnostics = {
	readSkill: ['Could not read the skill.', '无法读取技能。', '無法讀取技能。'],
	readLibrary: ['Could not read the skill library.', '无法读取技能库。', '無法讀取技能庫。'],
	scanDirectory: ['Could not scan the skill directory.', '无法扫描技能目录。', '無法掃描技能目錄。'],
	outsideSkillDirectory: ['The skill file is outside authorized folders, contains a link, or changed during reading.', '技能文件超出授权目录、含有链接或在读取时发生变化。', '技能檔案超出授權目錄、含有連結或在讀取時發生變化。'],
	fileLimit: ['This skill file exceeds 50 MB.', '此技能文件超过 50 MB。', '此技能檔案超過 50 MB。'],
	chooseSkillFile: ['Choose a file in the skill folder.', '请选择技能目录中的文件。', '請選擇技能目錄中的檔案。'],
	notUtf8: ['The selected skill file is not UTF-8 text.', '所选技能文件不是 UTF-8 文本。', '所選技能檔案不是 UTF-8 文字。'],
	fileListLimit: ['The supporting files for this skill exceed the scan limit.', '此技能的配套文件列表超过扫描上限。', '此技能的配套檔案列表超過掃描上限。'],
	missingFrontmatter: ['The complete skill frontmatter was not found within the first 128 KiB.', '找不到完整的技能说明头部（最多读取 128 KiB）。', '找不到完整的技能說明頭部（最多讀取 128 KiB）。'],
	invalidFrontmatter: ['The skill frontmatter format is invalid. Check the YAML.', '技能说明头部格式无效，请检查 YAML。', '技能說明頭部格式無效，請檢查 YAML。'],
	invalidNameType: ['The skill name (name) must be text.', '技能名称（name）须为文字。', '技能名稱（name）須為文字。'],
	missingDescription: ['The skill needs a valid description (description).', '技能缺少有效的说明（description）。', '技能缺少有效的說明（description）。'],
	invalidNameLength: ['The skill name must be 1 to 64 characters long.', '技能名称须为 1 至 64 个字符。', '技能名稱須為 1 至 64 個字元。'],
	missingUiDescription: ['The skill’s UI description points to a location that does not exist.', '技能界面说明指向了不存在的位置。', '技能界面說明指向了不存在的位置。'],
	uiDescriptionLimit: ['The skill’s UI description exceeds 64 KiB.', '技能界面说明超过 64 KiB。', '技能界面說明超過 64 KiB。'],
	invalidSharedPath: ['The shared path is invalid or is in the Obsidian configuration folder.', '共享路径无效或属于 Obsidian 配置目录。', '共享路徑無效或屬於 Obsidian 設定目錄。'],
	skippedConfigFolder: ['Skipped the Obsidian configuration folder.', '已略过 Obsidian 配置目录。', '已略過 Obsidian 設定目錄。'],
	missingLinkedFolder: ['The skill folder link points to a location that does not exist.', '技能目录链接指向了不存在的位置。', '技能目錄連結指向了不存在的位置。'],
	unauthorizedLink: ['The link target is outside the skill folders authorized for this turn.', '链接目标不在本轮已授权的技能目录中。', '連結目標不在本輪已授權的技能目錄中。'],
	containsConfigFolder: ['This skill’s folder contains the Obsidian configuration folder. Move the skill to its own subfolder.', '技能所在文件夹包含 Obsidian 配置目录，请将技能放入独立的子文件夹。', '技能所在資料夾包含 Obsidian 設定目錄，請將技能放入獨立的子資料夾。'],
	scanLimit: ['The scan reached a limit of 6 levels, 2,000 folders, or 20,000 entries. The list may be incomplete.', '本次扫描达到上限（6 层、2000 个目录或 20000 个条目），列表可能不完整。', '本次掃描達到上限（6 層、2000 個目錄或 20000 個條目），列表可能不完整。'],
	outsideVaultSkillFolder: ['The path is outside this vault’s skills folder.', '路径超出当前库的技能目录。', '路徑超出目前庫的技能目錄。'],
	unsupportedFiles: ['The skill folder contains links or special files.', '技能目录中含有链接或特殊文件。', '技能目錄中含有連結或特殊檔案。'],
	invalidFile: ['The file does not meet the skill size or safety limits.', '文件不符合技能大小或安全限制。', '檔案不符合技能大小或安全限制。'],
	invalidTemporaryDirectory: ['The temporary operation folder is invalid.', '无效的临时操作目录。', '無效的臨時操作目錄。'],
	changedSkill: ['The skill was modified elsewhere. Reload it.', '技能在其他地方已修改，请重新加载。', '技能在其他地方已修改，請重新載入。'],
	invalidSkillFilePath: ['The skill file location is invalid.', '无效的技能文件位置。', '無效的技能檔案位置。'],
	missingSkillMd: ['No SKILL.md file found.', '没有找到 SKILL.md。', '沒有找到 SKILL.md。'],
	invalidUsageRecord: ['The skill usage record format is invalid.', '技能使用记录格式无效。', '技能使用記錄格式無效。'],
	builtinReadOnly: ['Built-in skills are read-only. Use Restore to reset them.', '内置技能只读，可通过恢复功能还原。', '內建技能唯讀，可通過恢復功能還原。'],
	modifiedElsewhereKeepDraft: ['The file was modified elsewhere. Reload it or keep the draft.', '文件已在其他地方修改，请重新载入或保留草稿。', '檔案已在其他地方修改，請重新載入或保留草稿。'],
	modifiedElsewhere: ['The file was modified elsewhere.', '文件已在其他地方修改。', '檔案已在其他地方修改。'],
	missingDescriptor: ['No skill descriptor file found.', '未找到技能说明文件。', '未找到技能說明檔案。'],
	missingInstalledDescriptor: ['No skill descriptor file found.', '没有找到技能说明文件。', '沒有找到技能說明檔案。'],
	previewAgain: ['Preview the skill again before installing.', '请重新预览要安装的技能。', '請重新預覽要安裝的技能。'],
	noTextPreview: ['This file cannot be previewed as text.', '此文件不能作为文字预览。', '此檔案不能作為文字預覽。'],
	confirmUninstallAgain: ['The file changed. Refresh and confirm uninstalling again.', '文件已改变，请刷新并重新确认卸载。', '檔案已改變，請重新整理並重新確認解除安裝。'],
	noBuiltinSkill: ['This built-in skill was not found.', '没有这个内置技能。', '沒有這個內建技能。'],
	builtinNameConflict: ['A skill already uses this name.', '同名技能已被占用。', '同名技能已被佔用。'],
	confirmBuiltinAgain: ['The built-in skill status changed. Refresh and confirm again.', '内置技能状态已变化，请刷新后重新确认。', '內建技能狀態已變化，請重新整理後重新確認。'],
	confirmResetVersion: ['The local built-in skill was modified. Confirm the version to reset.', '本地内置技能已被修改，请先确认要重置的版本。', '本機內建技能已被修改，請先確認要重置的版本。'],
	confirmResetAgain: ['The skill file changed. Confirm the reset again.', '技能文件已改变，请重新确认重置。', '技能檔案已改變，請重新確認重置。'],
	otherSourceNameConflict: ['Another source uses this name.', '这个名称已被其他来源使用。', '這個名稱已被其他來源使用。'],
	recommendationChanged: ['The automatic suggestion scope changed. Reload it.', '自动推荐范围已发生变化，请重新载入。', '自動推薦範圍已發生變化，請重新載入。'],
	metadataChanged: ['The display information changed. Reload it.', '显示信息已发生变化，请重新载入。', '顯示資訊已發生變化，請重新載入。'],
	invalidIcon: ['The icon must be inside the skill folder.', '图标应位于该技能的文件夹内。', '圖標應位於該技能的資料夾內。'],
	invalidColor: ['Use #RRGGBB for the brand color.', '品牌色格式应为 #RRGGBB。', '品牌色格式應為 #RRGGBB。'],
	tooManyFiles: ['The skill contains too many files.', '技能包含过多文件。', '技能包含過多檔案。'],
	skillSizeLimit: ['The skill exceeds 50 MB.', '技能超过 50 MB。', '技能超過 50 MB。'],
	contentsChanged: ['The skill contents changed. Preview it again.', '技能内容已变化，请重新预览。', '技能內容已變化，請重新預覽。'],
	invalidUiDescription: ['The skill’s UI description file has an invalid format.', '技能的界面说明文件格式不正确。', '技能的界面說明檔案格式不正確。'],
	invalidGitHubRedirect: ['GitHub redirected the download to an unsupported location.', 'GitHub 将下载请求转向了不支持的位置。', 'GitHub 將下載請求轉向了不支援的位置。'],
	githubSizeLimit: ['The data returned by GitHub exceeds the skill size limit.', 'GitHub 返回的数据超过技能大小限制。', 'GitHub 傳回的資料超過技能大小限制。'],
	invalidGitHubData: ['GitHub returned invalid data.', 'GitHub 返回的资料无效。', 'GitHub 傳回的資料無效。'],
	invalidGitHubVersion: ['GitHub did not provide a valid version.', 'GitHub 未提供有效版本。', 'GitHub 未提供有效版本。'],
	choosePublicGitHubSkill: ['Enter the URL of a public GitHub repository or one of its skill folders.', '请输入公开 GitHub 仓库或其中的技能文件夹地址。', '請輸入公開 GitHub 倉庫或其中的技能資料夾位址。'],
	missingDefaultBranch: ['No default branch found.', '未找到默认分支。', '未找到預設分支。'],
	selectGitHubFolder: ['GitHub could not list the entire folder. Choose a specific skill folder.', 'GitHub 无法完整列出此文件夹。请选择具体技能文件夹。', 'GitHub 無法完整列出此資料夾。請選擇具體技能資料夾。'],
	missingGitHubFolder: ['The specified GitHub skill folder could not be found.', 'GitHub 上找不到指定技能文件夹。', 'GitHub 上找不到指定技能資料夾。'],
	unsafeSkillPaths: ['The skill contains links or unsafe paths.', '技能包含链接或不安全的路径。', '技能包含連結或不安全的路徑。'],
	invalidSkillManifest: ['The GitHub skill manifest is invalid.', 'GitHub 技能清单无效。', 'GitHub 技能清單無效。'],
	readSkillFile: ['Could not read the skill file.', '无法读取技能文件。', '無法讀取技能檔案。'],
	importLimit: ['A skill can contain up to 2,000 files and 50 MB.', '技能最多包含 2000 个文件、50 MB。', '技能最多包含 2000 個檔案、50 MB。'],
	invalidCuratedList: ['The curated skills list has an invalid format.', '精选技能列表格式无效。', '精選技能列表格式無效。'],
} satisfies Record<string, Localized<string>>;

const githubDownload = [
	'GitHub did not return the public skill file ({status}). Check the URL or retry later.',
	'GitHub 未返回公开技能文件（{status}）。请核对地址，或稍后重试。',
	'GitHub 未傳回公開技能檔案（{status}）。請核對位址，或稍後重試。',
] as const satisfies Localized<string>;

// These messages can come from saved skill records. Keep their original text in storage and in model requests.
const byOriginal = new Map(Object.values(diagnostics).map(copy => [copy[1], copy]));

export function skillDiagnostic(message: string): string {
	const copy = byOriginal.get(message);
	if (copy) return selectUiText(copy);
	const status = /^GitHub 未返回公开技能文件（(\d+)）。请核对地址，或稍后重试。$/u.exec(message)?.[1];
	return status ? formatUiText(selectUiText(githubDownload), { status }) : message;
}
