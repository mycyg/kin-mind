/* Where her copy of 微信 lies, and the key to it. */
import { PathPickerGlass } from '../../../ui/PathPickerGlass.js'
import { GlassButton } from '../../../ui/Controls.js'
import { Note } from '../../../ui/Quiet.js'
import { WORDS } from '../../../words.js'
import type { WeChatConfigPatch } from '../../lg-fetch.js'
import type { SectionProps } from '../kit.js'
import { useDoing } from '../work/doing.js'
import { Choose, Deep, Named, optionsOf, Secret, useQuestion } from '../work/parts.js'
import { put } from '../work/tray.js'
import type { ArchiveConfig, PutConfig } from './Archive.js'

const KINDS = optionsOf<ArchiveConfig['adapter']>(WORDS.archiveFrom, { wx4_sqlcipher: '只读访问' })
const A_KEY = /^[a-f0-9]{64}$/i
const changed = () => '已修改'

export function Source({ config, value, set, keep, paneRef, ready }: Pick<SectionProps, 'paneRef'> & {
  config: ArchiveConfig; value: <K extends keyof ArchiveConfig>(field: K) => ArchiveConfig[K]; set: PutConfig; keep: (patch: WeChatConfigPatch) => Promise<unknown>; ready: boolean
}) {
  const [ask, question] = useQuestion(paneRef)
  const { run } = useDoing()
  const kind = value('adapter')
  const folder = kind === 'wx4_dir' || kind === 'wx4_sqlcipher'
  const field = folder ? 'dbDir' : 'dbPath'
  const locked = kind === 'wx4_sqlcipher' || config.hasKey || !!config.credentialError
  return <>
    {config.credentialError ? <Note tone="warn">无法读取解密密钥，请在「数据源」中重新填写。</Note> : !ready && config.enabled && <Note tone="warn">数据源未就绪，请检查配置。</Note>}
    <Deep label="数据源" end={WORDS.archiveFrom[kind]}>
      <div className="fields">
        <Named label="数据格式"><Choose label="数据格式" value={kind} options={KINDS} change={(next) => set('adapter', '数据源', next, (one) => WORDS.archiveFrom[one])}/></Named>
        <PathPickerGlass key={kind} paneRef={paneRef} label={folder ? '数据目录' : '数据库文件'} kind={folder ? 'directory' : 'file'} purpose="wechat-db" value={value(field)} onChange={(path) => set(field, folder ? '数据目录' : '数据库文件', path, changed)}/>
        <PathPickerGlass paneRef={paneRef} label="媒体文件目录" kind="directory" value={value('mediaDir')} onChange={(path) => set('mediaDir', '媒体文件目录', path, changed)}/>
        {locked && <Secret label="解密密钥" kept={config.hasKey} hint="请输入 64 位十六进制密钥" onReplace={(key) => {
          if (!A_KEY.test(key)) return false
          put<string>({ key: 'wechat-archive.key', label: '微信解密密钥', before: '', after: key, say: (one) => one ? '新密钥' : '原密钥', commit: (keyHex) => keep({ keyHex }) })
          return true
        }}/>}
        {(config.hasKey || config.credentialError) && <div className="whole"><GlassButton tone="bare" danger onClick={(event) => ask({
          anchor: event.currentTarget, act: '移除', text: '移除后需重新填写解密密钥才能读取加密数据库。', run: () => void run('key', () => keep({ clearKey: true })),
        })}>移除密钥</GlassButton></div>}
      </div>
    </Deep>
    {question}
  </>
}
