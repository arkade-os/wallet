import Header from './Header'
import Text from '../../components/Text'
import Content from '../../components/Content'
import { useEffect, useState } from 'react'
import { localizedAgo, prettyLongText } from '../../lib/format'
import { clearLogs, getLogs, LogLine } from '../../lib/logs'
import FlexCol from '../../components/FlexCol'
import FlexRow from '../../components/FlexRow'
import Button from '../../components/Button'
import ButtonsOnBottom from '../../components/ButtonsOnBottom'
import { EmptyLogsList } from '../../components/Empty'
import Focusable from '../../components/Focusable'
import { useCopyToClipboard } from '../../hooks/useCopyToClipboard'
import { useTranslation } from '../../providers/language'
import { isNativeHost } from '../../lib/nativeBridge'
import { isNativeMobile } from '../../lib/nativePlatform'
import { shareData } from '../../lib/share'
import { useToast } from '../../components/Toast'

function LogsTable({ logs }: { logs: LogLine[] }) {
  const [focused, setFocused] = useState(false)

  const copyToClipboard = useCopyToClipboard()
  const { t } = useTranslation()

  const color = (level: string): string => {
    if (level === 'info') return ''
    if (level === 'warn') return 'orange'
    if (level === 'error') return 'red'
    return ''
  }

  const numChars = (v: string) => Math.floor((36 - v.length) / 2)

  if (logs.length === 0) {
    return <EmptyLogsList />
  }

  const key = ({ time, msg, level }: LogLine) => `${time}${msg}${level}`

  const focusOnFirstRow = () => {
    setFocused(true)
    if (logs.length === 0) return
    const id = key([...logs].reverse()[0])
    const first = document.getElementById(id) as HTMLElement
    if (first) first.focus()
  }

  const focusOnOuterShell = () => {
    setFocused(false)
    const outer = document.getElementById('outer') as HTMLElement
    if (outer) outer.focus()
  }

  const ariaLabel = (l?: LogLine) => {
    if (!l) return t('logs.pressEnter')
    return t('logs.logAt', { time: localizedAgo(l.time, t), msg: l.msg })
  }

  return (
    <Focusable id='outer' inactive={focused} onEnter={focusOnFirstRow} ariaLabel={ariaLabel()}>
      <div style={{ margin: '1rem' }} className='scroll-fade'>
        <FlexCol gap='0.5rem'>
          {[...logs].reverse().map(({ time, msg, level }) => (
            <Focusable
              inactive={!focused}
              onEnter={() => copyToClipboard(msg)}
              onEscape={focusOnOuterShell}
              id={key({ time, msg, level })}
              key={key({ time, msg, level })}
              ariaLabel={ariaLabel({ time, msg, level })}
            >
              <FlexRow between>
                <Text color={color(level)}>{localizedAgo(time, t)}</Text>
                <Text color='neutral-500' copy={msg}>
                  {prettyLongText(msg.replace('...', ''), numChars(localizedAgo(time, t)))}
                </Text>
              </FlexRow>
            </Focusable>
          ))}
        </FlexCol>
      </div>
    </Focusable>
  )
}

export default function Logs() {
  const copyToClipboard = useCopyToClipboard()
  const { toast } = useToast()
  const [logs, setLogs] = useState<LogLine[]>([])
  const [load, setLoad] = useState(true)
  const { t } = useTranslation()

  useEffect(() => {
    if (!load) return
    setLogs(getLogs())
    setLoad(false)
  }, [load])

  const handleClear = () => {
    clearLogs() // clear logs from local storage
    setLoad(true) // to reload page and show empty logs
  }

  const handleExport = async () => {
    if (logs?.length === 0) return
    const csvHeader =
      Object.keys(logs[0])
        .map((k) => `"${k}"`)
        .join(',') + '\n'
    const csvBody = [...logs]
      .reverse()
      .map((row) =>
        Object.values(row)
          .map((k) => `"${k}"`)
          .join(','),
      )
      .join('\n')
    if (isNativeMobile()) {
      try {
        await shareData({ title: 'arkade_logs.csv', text: csvHeader + csvBody })
      } catch {
        toast(t('native.shareLogsFailed'))
      }
      return
    }
    if (isNativeHost()) {
      await copyToClipboard(csvHeader + csvBody)
      return
    }
    const hiddenElement = document.createElement('a')
    hiddenElement.href = 'data:text/csv;charset=utf-8,' + encodeURI(csvHeader + csvBody)
    hiddenElement.target = '_blank'
    hiddenElement.download = 'arkade_logs.csv'
    document.body.appendChild(hiddenElement) // required for firefox
    hiddenElement.click()
    hiddenElement.remove()
  }

  return (
    <>
      <Header auxFunc={handleClear} auxText={t('settings.clear')} back text={t('settings.logs')} />
      <Content>
        <LogsTable logs={logs} />
      </Content>
      <ButtonsOnBottom>
        <Button
          onClick={handleExport}
          label={isNativeMobile() ? t('common.share') : isNativeHost() ? t('common.copy') : t('settings.exportToCsv')}
          disabled={logs.length === 0}
        />
      </ButtonsOnBottom>
    </>
  )
}
