/* What is needed now and then: a way of working worth keeping, and what was allowed for good. */
import { useState } from 'react'
import { pushToast } from '../../../store.js'
import { GlassButton } from '../../../ui/Controls.js'
import { Fold, Note } from '../../../ui/Quiet.js'
import { allowSays, asWritten, human, sayError } from '../../../words.js'
import { clearWorkAllowRules, getRecipes, saveRecipe } from '../../lg-fetch.js'
import type { LgWork } from '../../lg-fetch.js'
import { identity, useText } from '../TaskRail.js'
import { useRead } from './crew.js'

/** 保存为技能: only there when she has found one worth keeping. */
export function Recipes({ item }: { item: LgWork }) {
  const list = useRead(() => getRecipes(item.id), item.id + '-' + item.recipeRevision)
  const [busy, setBusy] = useState('')
  const [saved, setSaved] = useState(new Map<string, string>())
  const [error, setError] = useState('')
  const recipes = list.data?.readyRecipes ?? []
  const resolve = useText(recipes.flatMap(recipe => [recipe.title, recipe.description]))
  if (!recipes.length) return null
  const save = async (id: string) => {
    setBusy(id); setError('')
    try {
      const { name } = await saveRecipe(item.id, id)
      if (!name) throw Error()
      setSaved(was => new Map(was).set(id, asWritten(name)))
      pushToast('技能已保存')
    } catch (e) { setError(sayError(e, 'save')) }
    finally { setBusy('') }
  }
  return <Fold label="保存为技能" count={recipes.length > 1 ? recipes.length : undefined}>
    {recipes.map(recipe => <div className="recipe" key={recipe.id}>
      <p><b>{asWritten(resolve(recipe.title))}</b><small>{human(resolve(recipe.description))}</small></p>
      {saved.has(recipe.id) ? <span className="state" data-s="ok">已保存</span> : <GlassButton busy={busy === recipe.id} disabled={!!busy} onClick={() => void save(recipe.id)}>保存</GlassButton>}
    </div>)}
    {error && <Note tone="bad">{error}</Note>}
  </Fold>
}

/** 已放行规则 */
export function Allowed({ item, refresh }: { item: LgWork; refresh: () => void }) {
  const [busy, setBusy] = useState(false)
  const [gone, setGone] = useState('')
  const generation = item.generation ?? 1
  const rules = item.allowRules?.filter(rule => (rule.generation ?? generation) === generation) ?? []
  const key = rules.map(rule => rule.id).join()
  if (item.tainted || !rules.length || gone === key) return null
  const clear = async () => {
    setBusy(true)
    try {
      if (!(await clearWorkAllowRules(identity(item))).ok) throw Error()
      setGone(key)
      pushToast('已撤销全部规则')
    } catch (e) { pushToast({ tone: 'bad', message: sayError(e, 'act') }) }
    finally { setBusy(false); refresh() }
  }
  return <Fold label="已放行规则" count={rules.length}>
    <ul className="allowed">{rules.map(rule => <li key={rule.id}>{allowSays(rule)}</li>)}</ul>
    <div className="rare-acts"><GlassButton busy={busy} onClick={() => void clear()}>全部撤销</GlassButton></div>
  </Fold>
}
