import { useContext } from 'react'
import Header from './Header'
import { useWalletOptions } from '../../providers/options'
import Content from '../../components/Content'
import { SettingsOptions, SettingsSections } from '../../lib/types'
import Menu from '../../components/Menu'
import { DevModeContext } from '../../providers/devMode'
import { OperatorContext } from '../../providers/operator'
import { isMainnet } from '../../lib/constants'
import { configuredLnurlServer } from '../../lib/receive/lnurlRail'
import Padded from '../../components/Padded'
import { useTranslation } from '../../providers/language'

export default function Advanced() {
  const { devMode } = useContext(DevModeContext)
  const { operatorInfo } = useContext(OperatorContext)
  const { t } = useTranslation()
  const rows = useWalletOptions()
    .filter((o) => o.section === SettingsSections.Advanced)
    .filter((o) => o.option !== SettingsOptions.Contracts || devMode)
    .filter((o) => o.option !== SettingsOptions.Operator || !isMainnet(operatorInfo.network))
    .filter((o) => o.option !== SettingsOptions.Lnurl || Boolean(configuredLnurlServer()))

  return (
    <>
      <Header text={t('settings.advanced')} back />
      <Content>
        <Padded>
          <div className='settings-page'>
            <section className='settings-section'>
              <p className='settings-section-label'>{t('settings.advanced')}</p>
              <Menu rows={rows} styled />
            </section>
          </div>
        </Padded>
      </Content>
    </>
  )
}
