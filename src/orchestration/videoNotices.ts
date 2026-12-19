// First item is the current stored message, second is also the legacy stored
// value. Only application-authored notices participate in localization.
export const videoNotices = {
	permission: ['Settings or permissions changed. Requests paused. Check the original job and save location.', '设置或权限已变化，已暂停后续请求。请核对原任务与保存位置。', '設定或權限已變更，已暫停後續請求。請核對原任務與儲存位置。'],
	legacy: ['This older video lacks verification data. Check the original file manually. Do not resubmit.', '旧版视频缺少发布时的校验信息，请手动核对原文件，勿重复提交。', '舊版影片缺少發佈時的驗證資訊，請手動核對原始檔案，勿重複提交。'],
	moved: ['The saved video is no longer at its original location. Check the file first.', '已保存的视频文件不在原位置，请先核对文件。', '已儲存的影片不在原位置，請先核對檔案。'],
	credentials: ['The original video connection was disabled or its key changed.', '原视频连接已停用或密钥已变更。', '原影片連線已停用或金鑰已變更。'],
	timeout: ['Video generation timed out. You can check the same job again.', '等待视频生成已超时。可继续查询同一任务。', '等待影片產生已逾時。可繼續查詢同一任務。'],
	failed: ['The provider could not complete the video job.', '服务商未能完成视频任务。', '服務商未能完成影片任務。'],
	connection: ['The original Ark video connection changed.', '原方舟视频连接已变更。', '原方舟影片連線已變更。'],
	expired: ['Ark video job expired.', '方舟视频任务已过期。', '方舟影片任務已過期。'],
	cancelled: ['Ark cancelled the video job.', '方舟已取消视频任务。', '方舟已取消影片任務。'],
	arkFailed: ['Ark could not generate the video.', '方舟未能生成视频。', '方舟未能產生影片。'],
	saved: ['Video saved but not delivered. Check permissions and the original file. Do not resubmit.', '视频已保存，尚未完成交付。请核对权限和原文件，勿重复提交。', '影片已儲存，尚未完成交付。請核對權限和原始檔案，勿重複提交。'],
	unavailable: ['The provider can no longer look up this video job.', '服务商已无法查询此视频任务。', '服務商已無法查詢此影片任務。'],
	pending: ['A saved video was recorded. Check the file first. Resuming will verify the original file before proceeding.', '已有视频保存记录，请先核对文件。继续检查时会先验证原文件。', '已有影片儲存記錄，請先核對檔案。繼續檢查時會先驗證原始檔案。'],
	download: ['Video download incomplete. Check the same job again to download the video.', '视频下载未完成，可重新查询后下载。', '影片下載未完成，可重新查詢後下載。'],
	query: ['Could not check video progress. You can check the same job again.', '查询视频进度失败，可继续查询同一任务。', '查詢影片進度失敗，可繼續查詢同一任務。'],
	unknown: ['No valid video job ID. Submission unconfirmed. Check the provider records first. Do not resubmit.', '未取得有效的视频任务编号，结果尚未确认。请先核对服务商记录，勿重复提交。', '未取得有效的影片任務編號，結果尚未確認。請先核對服務商記錄，勿重複提交。'],
	changed: ['Settings or permissions changed. No request sent.', '设置或权限已变化，本次没有发送。', '設定或權限已變更，本次沒有傳送。'],
	unsent: ['No video request sent. Check source materials or model settings.', '本次没有发出视频请求，请检查素材或模型设置。', '本次沒有送出影片請求，請檢查素材或模型設定。'],
	accepted: ['The provider accepted the video job but recording it failed. Check the original job. Do not resubmit.', '服务已接收视频任务，登记异常。请核对原任务，勿重复提交。', '服務已接收影片任務，登記異常。請核對原任務，勿重複提交。'],
} as const;

const known = new Map<string, readonly [string, string, string]>();
for (const notice of Object.values(videoNotices)) {
	known.set(notice[0], notice);
	known.set(notice[1], notice);
}

export function videoNoticeText(message: string): readonly [string, string, string] {
	return known.get(message) ?? [message, message, message];
}

export function videoToolError(message?: string): string | undefined {
	return message === undefined ? undefined : videoNoticeText(message)[0];
}
