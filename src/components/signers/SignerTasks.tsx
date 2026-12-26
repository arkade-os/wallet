import { useId, useState } from 'react'
import HardwareWalletIcon from '../../icons/HardwareWallet'
import { prettyDate } from '../../lib/format'
import { signerErrorText } from '../../lib/signers/errorText'
import type { SignerLink, SignerTask } from '../../lib/signers/types'
import { useLanguage } from '../../providers/language'
import Button from '../Button'
import ErrorMessage from '../Error'

interface SignerTasksProps {
  link: SignerLink
  /** After every try, also a failed one: a part of the work can be done. Read the tasks again. */
  onFinished: () => void
  /** At most one of each kind, the most urgent one first. */
  tasks: readonly SignerTask[]
}

export default function SignerTasks({ link, onFinished, tasks }: SignerTasksProps) {
  const { language, t } = useLanguage()
  const heading = useId()
  const [running, setRunning] = useState<SignerTask['kind']>()
  const [failed, setFailed] = useState<{ kind: SignerTask['kind']; text: string }>()

  if (!tasks.length) return null

  const texts: Record<SignerTask['kind'], { title: string; text: string }> = {
    'interrupted-send': { title: t('signer.taskSend'), text: t('signer.taskSendText') },
    swaps: { title: t('signer.taskSwaps'), text: t('signer.taskSwapsText') },
    'recover-coins': { title: t('signer.taskCoins'), text: t('signer.taskCoinsText') },
    'expired-deposit': { title: t('signer.taskDeposit'), text: t('signer.taskDepositText') },
    'operator-key': { title: t('signer.taskKey'), text: t('signer.taskKeyText') },
  }

  const sign = async (task: SignerTask) => {
    setFailed(undefined)
    setRunning(task.kind)
    try {
      await link.run(texts[task.kind].title, () => task.run(), { swaps: task.swaps })
    } catch (error) {
      setFailed({ kind: task.kind, text: signerErrorText(error) })
    }
    setRunning(undefined)
    onFinished()
  }

  const row = (task: SignerTask) => {
    const { title, text } = texts[task.kind]
    const date = task.deadline ? prettyDate(task.deadline, language) : ''
    const error = failed?.kind === task.kind ? failed.text : ''
    return (
      <li key={task.kind} className='flex flex-col gap-3 p-4 not-first:border-t not-first:border-neutral-100'>
        <div className='flex gap-3'>
          <span aria-hidden className='shrink-0 text-(--purpletext)'>
            <HardwareWalletIcon size={24} />
          </span>
          <div className='flex flex-col gap-1 text-sm text-neutral-700'>
            <h3 className='text-base! font-medium! text-foreground'>{title}</h3>
            <p>{text}</p>
            {date ? <p className='font-medium text-foreground'>{t('signer.taskDeadline', { date })}</p> : null}
            {task.signatures && task.signatures > 10 ? (
              <p>{t('signer.taskSignatures', { count: task.signatures })}</p>
            ) : null}
          </div>
        </div>
        <div role='alert' className='empty:hidden'>
          {error ? <ErrorMessage error text={error} /> : null}
        </div>
        <Button
          ariaLabel={`${t('signer.signNow')}: ${title}`}
          label={t('signer.signNow')}
          loading={running === task.kind}
          disabled={running !== undefined && running !== task.kind}
          onClick={() => sign(task)}
        />
      </li>
    )
  }

  return (
    <section aria-labelledby={heading} className='home-section'>
      <h2 id={heading} className='home-section-label px-1'>
        {t('signer.waiting')}
      </h2>
      <ul className='settings-row-group'>{tasks.map(row)}</ul>
    </section>
  )
}
