import { useT } from '../i18n/I18nContext.jsx'
import { canPlay } from '../../shared/health.js'

export function ReadyNotice({ health, onOpenWizard, onRecheck }) {
  const t = useT()
  if (!health || canPlay(health)) return null
  const missing = health.reason === 'missing-tools'
  return (
    <div className="notice notice--warn" role="alert">
      <span>{t(missing ? 'gate.blocked' : `health.${health.reason}`)}</span>
      {missing && <button type="button" onClick={onOpenWizard}>{t('health.openWizard')}</button>}
      {!missing && health.reason !== 'updating' && <button type="button" onClick={onRecheck}>{t('health.recheck')}</button>}
    </div>
  )
}
