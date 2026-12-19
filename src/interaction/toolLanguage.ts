import type { ToolResult } from '../types';
import { isToolNotApproved } from '../tools/support/approvalDecision';
import { uiLanguage, type UiLanguage } from './uiLanguage';

// Only used for the application's approval labels. Targets, diffs, commands,
// edited drafts, remote descriptions and actual outputs never go through it.
const labels = new Map<string, readonly [string, string]>([
	['Create file', ['创建文件', '建立檔案']],
	['Modify file', ['修改文件', '修改檔案']],
	['Delete file', ['删除文件', '刪除檔案']],
	['Restore writing rules', ['恢复写作规则', '還原寫作規則']],
	['Let the user inspect, edit and save the complete SKILL.md draft.', ['允许用户审阅、编辑和保存完整的 SKILL.md 草稿。', '允許使用者審閱、編輯和儲存完整的 SKILL.md 草稿。']],
	['Preview a package from the official curated list, a public GitHub skill directory or mcode-stack/ronny, mcode-stack/jiachen, mcode-stack/req-tpm or mcode-stack/youfang. Install after the user selects a destination and confirms.', ['预览来自官方精选列表、公开 GitHub 技能目录或 mcode-stack/ronny、mcode-stack/jiachen、mcode-stack/req-tpm、mcode-stack/youfang 的技能包。用户选择安装位置并确认后才会安装。', '預覽來自官方精選清單、公開 GitHub 技能目錄或 mcode-stack/ronny、mcode-stack/jiachen、mcode-stack/req-tpm、mcode-stack/youfang 的技能包。使用者選擇安裝位置並確認後才會安裝。']],
	['Prompt or listed materials will be sent to Volcengine Ark Agent Plan and may consume quota.', ['提示词或所列素材会发送给 Volcengine Ark Agent Plan，可能消耗额度。', '提示詞或所列素材會傳給 Volcengine Ark Agent Plan，可能消耗額度。']],
	['Review skill', ['审阅技能', '審閱技能']],
	['Read remote image', ['读取网络图片', '讀取網路圖片']],
	['Approve MCP tool call', ['批准 MCP 工具调用', '核准 MCP 工具呼叫']],
	['Approve web search', ['批准网页搜索', '核准網頁搜尋']],
	['Approve web fetch', ['批准抓取网页', '核准擷取網頁']],
	['Allow reading browser tab', ['允许读取网页标签', '允許讀取網頁分頁']],
	['Open page in current tab', ['在当前标签打开网页', '在目前分頁開啟網頁']],
	['Open page in Obsidian', ['在 Obsidian 打开网页', '在 Obsidian 開啟網頁']],
	['Close browser tab', ['关闭网页标签', '關閉網頁分頁']],
	['Approve Obsidian browser action', ['批准操作 Obsidian 网页', '核准操作 Obsidian 網頁']],
	['Merge web extraction records', ['合并网页提取记录', '合併網頁擷取紀錄']],
	['Extract page and save JSON', ['提取网页并保存 JSON', '擷取網頁並儲存 JSON']],
	['Staged for this task only. Writing files requires a separate check.', ['仅暂存供本任务使用。写入文件需要另行检查。', '僅暫存供本任務使用。寫入檔案需要另行檢查。']],
	['Read web pages in a batch', ['批量读取网页', '批次讀取網頁']],
	['Save long-term memory', ['保存长期记忆', '儲存長期記憶']],
	['Update long-term memory', ['更新长期记忆', '更新長期記憶']],
	['Remove long-term memory', ['移除长期记忆', '移除長期記憶']],
	['Delete conversation', ['删除对话', '刪除對話']],
	['Update conversation', ['更新对话', '更新對話']],
	['Fork conversation', ['分叉对话', '分支對話']],
	['Create and start conversation', ['创建并启动对话', '建立並啟動對話']],
	['Send message to conversation', ['向对话发送消息', '向對話傳送訊息']],
	['Approve image generation', ['批准生成图片', '核准產生圖片']],
	['Approve video generation', ['批准生成视频', '核准產生影片']],
	['Approve speech synthesis', ['批准语音合成', '核准語音合成']],
	['Approve speech recognition', ['批准语音识别', '核准語音辨識']],
	['Approve image generation from the prompt', ['批准根据提示词生成图片', '核准依照提示詞產生圖片']],
	['Approve video generation from the prompt', ['批准根据提示词生成视频', '核准依照提示詞產生影片']],
	['Approve editing the user-supplied video', ['批准编辑用户提供的视频', '核准編輯使用者提供的影片']],
	['Approve editing a user-supplied source image and returning a new image', ['批准编辑用户提供的原图并返回新图片', '核准編輯使用者提供的原圖並傳回新圖片']],
	['Approve speech synthesis from text', ['批准将文字合成为语音', '核准將文字合成為語音']],
	['Approve transcription of audio attached this turn', ['批准转写本轮附加的音频', '核准轉錄本輪附加的音訊']],
	['Current vault', ['当前笔记库', '目前的筆記庫']],
	['Trusted writing rules affect future chats in this directory.', ['可信的写作规则会影响此目录后续的聊天任务。', '受信任的寫作規則會影響此目錄後續的聊天任務。']],
	['Restoring these rules affects future chats in this directory.', ['恢复这些规则会影响此目录后续的聊天。', '還原這些規則會影響此目錄後續的聊天。']],
	['This writes outside the workspace.', ['此操作将写入工作区以外的文件。', '此操作會寫入工作區以外的檔案。']],
	['This writes outside the current vault.', ['此操作将写入当前笔记库以外的文件。', '此操作會寫入目前筆記庫以外的檔案。']],
	['Command can modify or delete vault notes. Execution is limited to the current vault with networking disabled.', ['此命令可修改或删除库内笔记。执行范围限于当前笔记库，网络仍关闭。', '此指令可修改或刪除庫內筆記。僅限目前筆記庫，網路仍關閉。']],
	['Command can modify or delete workspace files. Execution is limited to the current workspace with networking disabled.', ['此命令可修改或删除工作区文件。仅限当前工作区，网络仍关闭。', '此指令可修改或刪除工作區檔案。僅限目前工作區，網路仍關閉。']],
	['This command requests external files or network access.', ['此命令申请访问外部文件或联网。', '此指令要求存取外部檔案或連線至網路。']],
	['This system or shell cannot restrict execution to the vault. Confirm before running.', ['系统或终端无法将执行限制在笔记库内，运行前需要确认。', '系統或終端機無法限制在筆記庫內執行，執行前須確認。']],
	['This system or shell cannot restrict execution to the workspace. Confirm before running.', ['系统或终端无法将执行限制在工作区内，运行前需要确认。', '系統或終端機無法限制在工作區內執行，執行前須確認。']],
	['Create only listed files without overwriting. Web text stays local.', ['仅创建所列文件，不覆盖已有内容。网页正文保留在本地。', '只建立列出的檔案，不覆寫現有內容。網頁正文留在本機。']],
	['Page content read by this task, including requested screenshots, goes to the current chat model.', ['读取的网页内容及请求的截图会发给当前聊天模型。', '讀取的網頁內容及要求的螢幕擷取畫面會傳給目前的聊天模型。']],
	['Open in the current Obsidian browser session. Page content goes to the current model.', ['通过当前 Obsidian 网页会话打开，页面内容会发给当前模型。', '透過目前 Obsidian 網頁工作階段開啟，頁面內容會傳給目前的模型。']],
	['Preview local HTML and permitted resources from its directory. Page content goes to the current model.', ['在本机预览 HTML 及其目录中获准读取的资源，页面内容会发给当前模型。', '在本機預覽 HTML 和目錄中允許讀取的資源，頁面內容會傳給目前的模型。']],
	['Actions run in the current session. The site may process clicks and form contents.', ['操作会在当前会话中执行，网站可能处理点击或表单内容。', '操作會在目前工作階段執行，網站可能處理點擊或表單內容。']],
	['Unsaved page content may be lost.', ['未保存的页面内容可能丢失。', '未儲存的頁面內容可能遺失。']],
	['Request the image from this site and send it to the current model.', ['向此网站请求图片并交给当前模型。', '向此網站要求圖片並交給目前的模型。']],
	['Read the file outside the workspace and send requested content to the current model.', ['读取工作区外文件并将请求的内容交给当前模型。', '讀取工作區外檔案並將要求的內容交給目前的模型。']],
	['Read the entire image outside the vault and send it to the current model.', ['读取完整的库外图片并交给当前模型。', '讀取完整的庫外圖片並交給目前的模型。']],
	['Arguments will be passed to the enabled local program.', ['参数会交给已启用的本地程序。', '參數會交給已啟用的本機程式。']],
	['Permanently delete all messages, subagents, plans and backups in these conversations. This cannot be undone.', ['将永久删除所列对话的全部消息、子助手、计划和备份，无法撤销。', '將永久刪除所列對話的所有訊息、子助手、計畫和備份，無法復原。']],
]);

export function approvalLabel(value: string, language = uiLanguage()): string {
	if (language === 'en') return value;
	const tw = language === 'zh-TW';
	const known = labels.get(value);
	if (known) return known[tw ? 1 : 0];
	const count = /^Delete (\d+) conversations$/u.exec(value)?.[1];
	if (count) return tw ? `刪除 ${count} 段對話` : `删除 ${count} 段对话`;
	const search = /^Search (filenames|file contents) outside (vault|workspace)\. Pattern: (.+)\.$/u.exec(value);
	if (search) {
		const scope = search[2] === 'vault' ? (tw ? '筆記庫' : '笔记库') : (tw ? '工作區' : '工作区');
		const field = search[1] === 'filenames' ? (tw ? '檔案名稱' : '文件名') : (tw ? '檔案內容' : '文件内容');
		return tw ? `在${scope}外搜尋${field}。比對模式：${search[3]}。` : `在${scope}外搜索${field}。匹配模式：${search[3]}。`;
	}
	const range = /^Read the file outside the vault from line (\d+)(?:, up to (\d+) lines)?\.$/u.exec(value);
	if (range) return (tw ? '讀取庫外檔案，從第 ' : '读取库外文件，从第 ') + range[1] + ' 行' + (range[2] ? `，最多 ${range[2]} 行` : '') + '。';
	const request = /^(The search query(?: and original question for this turn)?|The URL|The prompt and listed materials|Arguments) will be (?:passed|sent) to (.+?)(?: to fetch and return the page text| and may consume quota)?\.$/u.exec(value);
	if (request) {
		const [, what, target] = request;
		if (what === 'Arguments') return tw ? `參數會傳給 ${target}。` : `参数会发送给 ${target}。`;
		if (what === 'The URL') return tw ? `網址會傳給 ${target}，由對方擷取網頁並傳回正文。` : `链接会发送给 ${target}，由对方抓取网页并返回正文。`;
		if (what === 'The prompt and listed materials') return tw ? `提示詞和所列素材會傳給 ${target}，可能消耗額度。` : `提示词和所列素材会发送给 ${target}，可能消耗额度。`;
		const query = tw ? '搜尋詞' : '搜索词';
		const question = what === 'The search query' ? '' : tw ? '和本輪原始問題' : '和本轮原始问题';
		return tw ? `${query}${question}會傳給 ${target}。` : `${query}${question}会发送给 ${target}。`;
	}
	return value;
}

// Localize only the application-owned envelope. In particular, never run a
// replacement over the body of a file, a command, or a remote tool response.
function isExternalOutput(name: string, result: ToolResult): boolean {
	const request = result.execution?.externalRequest;
	return request ? request.state !== 'not-sent' : name.startsWith('mcp__') && !result.approvalId;
}

export function isApprovalDenial(name: string, result: ToolResult): boolean {
	return result.isError && !isExternalOutput(name, result) && isToolNotApproved(result.content);
}

export function toolResultText(name: string, result: ToolResult, language: UiLanguage): string {
	const { content, isError } = result;
	const tw = language === 'zh-TW';
	if (isExternalOutput(name, result)) return content;
	if (isError && isToolNotApproved(content)) {
		const newline = content.indexOf('\n');
		const title = language === 'en' ? 'The user did not approve this operation.' : tw ? '使用者未核准本次操作。' : '用户未批准本次操作。';
		if (newline < 0) return title;
		const rest = content.slice(newline + 1);
		const prefix = language === 'en' ? "User's follow-up instruction: " : tw ? '使用者的下一步說明：' : '用户的下一步说明：';
		return title + '\n' + rest.replace(/^(?:User's follow-up instruction: |用户的下一步说明：)/u, prefix);
	}
	if (language === 'en') return content;
	if (isError) {
		switch (content) {
			case 'Task stopped.': return tw ? '任務已停止。' : '任务已停止。';
			case 'Tool execution failed.': return tw ? '工具執行失敗。' : '工具执行失败。';
			case 'AI review denied the operation. Do not bypass review.': return tw ? '自動審核未核准本次操作，請勿繞過審核。' : '自动审核未批准本次操作，请勿绕过审核。';
			case 'AI review incomplete. Operation stopped.': return tw ? '自動審核未完成，操作已停止。' : '自动审核未完成，操作已停止。';
			case 'Tool permissions have changed; resubmit the task.': return tw ? '工具權限已變更，請重新提交任務。' : '工具权限已变化，请重新提交任务。';
			case 'Outbound requests are not authorized for this task.': return tw ? '目前任務未授權對外請求。' : '当前任务未授权外发请求。';
			case 'File changed. Read and confirm again.': return tw ? '檔案已變更，請重新讀取並確認。' : '文件已变化，请重新读取和确认。';
			case 'Another task is modifying this file. Read and confirm again later.': return tw ? '其他任務正在修改此檔案，請稍後重新讀取並確認。' : '另一个任务正在修改此文件，请稍后重新读取和确认。';
		}
		if (content === 'Tool not authorized: ' + name) return (tw ? '未授權使用工具：' : '未授权使用工具：') + name;
		if (content === 'Tool unavailable: ' + name) return (tw ? '工具無法使用：' : '工具不可用：') + name;
	}
	if (isError) return content;
	if (name === 'Read' && result.fileRead) {
		const end = content.indexOf('\n');
		const header = end < 0 ? content : content.slice(0, end);
		const label = header.replace(/ \(lines (\d+)–(\d+)\)$/u, '（第 $1–$2 行）')
			.replace(/ \(empty file\)$/u, tw ? '（空檔案）' : '（空文件）');
		return end < 0 ? label : label + content.slice(end);
	}
	if (name === 'Glob' || name === 'Grep') {
		if (content === 'No matches.') return tw ? '找不到符合的結果。' : '未找到匹配结果。';
		if (content === 'No matching files.') return tw ? '找不到符合的檔案。' : '未找到匹配文件。';
	}
	if (name === 'Write' || name === 'Edit' || name === 'NotebookEdit' || name === 'DeleteFile') {
		const original = /^The user kept the original text of (.+)\. Continue with this confirmed text:\n\n/u.exec(content);
		if (original) return (tw ? `使用者保留了 ${original[1]} 的原文。已確認的正文如下。` : `用户保留了 ${original[1]} 的原文。已确认的正文如下。`) + '\n\n' + content.slice(original[0].length);
		const first = /^(Created|Updated|Deleted) (.+)\.(?=\n|$)/u.exec(content);
		if (!first) return content;
		const action = first[1] === 'Created' ? (tw ? '已建立' : '已创建') : first[1] === 'Deleted' ? (tw ? '已刪除' : '已删除') : '已更新';
		const details = content.slice(first[0].length);
		const split = details.indexOf('\n\n');
		const notes = split < 0 ? details : details.slice(0, split);
		const body = split < 0 ? '' : details.slice(split);
		const info = notes.split('\n').map(line => {
			if (line === 'Submitted content saved. Verify the original scope without rewriting.') return tw ? '已儲存提交的內容，無需重複寫入。' : '已保存提交的内容，无需重复写入。';
			if (line === 'The app verified the previous version and applied the exact replacement. Other content was preserved.') return tw ? '已核對原版本並精確替換，其餘內容保持原樣。' : '已核对原版本并精确替换，其余内容保持原样。';
			if (line === 'The user edited the draft during approval. Continue with the text actually saved:') return tw ? '使用者在核准時修改了草稿。以下為實際儲存的正文。' : '用户在审批时修改了拟稿。以下为实际保存的正文。';
			return line.replace(/^Backed up the original before (?:modification|deletion) to (.+)\.$/u, tw ? '原版本已備份至 $1。' : '原版本已备份到 $1。');
		}).join('\n');
		return `${action} ${first[2]}。${info}${body}`;
	}
	return content;
}
