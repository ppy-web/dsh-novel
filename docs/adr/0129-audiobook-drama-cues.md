# ADR-0129 — 多角色台词沿用听书的段落位置

Status: accepted

同一段正文可以拆成旁白与多句对白。播放层把台词当作段内音频，阅读器跟随、跳段和续听都使用原文段号。

## 权衡

模型分窗结果、手动改编和录音棚成品都可能产生不同的台词边界。让台词使用独立的持久位置会在换分角策略或切换录音成品后失去对应点，也会让阅读器为同一段重复移动。段落位置接受这些变化，跨次打开时从该段首句恢复。

会话保留当前台词与音频现场。保存剧本时附上段号及正文指纹，成品播放使用台词到原段的映射。显式提交录制才创建长期资产，连续听书使用容量受控的缓存，每本书的角色绑定可以独立于台词调整。

锚点：`src/client/tts/listen-session.ts` 的 `ListenSession`，`src/services/tts/drama-orchestrator.ts` 的 `DramaOrchestrator`，
`tests/client/tts/tts-drama-session.test.ts`，ADR-0075、ADR-0102。
