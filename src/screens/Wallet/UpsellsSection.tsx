import { useContext, ReactNode } from 'react'
import CoinsIcon from '../../icons/Coins'
import { NavigationContext, Pages } from '../../providers/navigation'
import { WalletContext } from '../../providers/wallet'
import { hapticLight } from '../../lib/haptics'
import { useTranslation } from '../../providers/language'

interface UpsellCardProps {
  icon: ReactNode
  title: string
  description: string
  testId: string
  disabled?: boolean
  onClick: () => void
}

function UpsellCard({ icon, title, description, testId, disabled, onClick }: UpsellCardProps) {
  const handleClick = () => {
    if (disabled) return
    hapticLight()
    onClick()
  }

  return (
    <button
      type='button'
      onClick={handleClick}
      disabled={disabled}
      data-testid={testId}
      className='home-upsell-card'
      style={{ touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent' }}
    >
      <div className='home-upsell-card__icon'>{icon}</div>
      <div className='home-upsell-card__copy'>
        <span className='home-upsell-card__title'>{title}</span>
        <span className='home-upsell-card__description'>{description}</span>
      </div>
    </button>
  )
}

/**
 * Homepage product upsells. These are inline entry points to DFX buy/sell.
 */
export default function UpsellsSection() {
  const { navigate } = useContext(NavigationContext)
  const { booting, dataReady, wallet } = useContext(WalletContext)
  const { t } = useTranslation()
  if (wallet.signer && !wallet.signer.capabilities.includes('ecdsa')) return null
  const homeBusy = Boolean(booting) && !dataReady

  const handleBuySell = () => {
    if (homeBusy) return
    navigate(Pages.AppDfx)
  }

  return (
    <section className='home-section'>
      <div className='px-1'>
        <span className='home-section-label'>{t('upsells.title')}</span>
      </div>
      <div className='home-section__content'>
        <UpsellCard
          icon={<CoinsIcon size={20} />}
          title={t('upsells.buySellTitle')}
          description={t('upsells.buySellDescription')}
          testId='upsell-buy-sell'
          disabled={homeBusy}
          onClick={handleBuySell}
        />
      </div>
    </section>
  )
}
