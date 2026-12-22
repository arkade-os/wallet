import { useTranslation } from '../providers/language'
import { Badge } from './ui/badge'

/** Trust chip shown wherever an unverified asset or app describes itself. */
export default function UnverifiedBadge() {
  const { t } = useTranslation()
  return (
    <Badge variant='outline' className='ml-1.5'>
      {t('components.unverified')}
    </Badge>
  )
}
