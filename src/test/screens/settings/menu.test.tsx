import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import SettingsMenu from '../../../screens/Settings/Menu'
import { ConnectContext } from '../../../providers/connect'
import { OptionsContext } from '../../../providers/options'
import { mockConnectContextValue } from '../connect-mocks'
import { mockOptionsContextValue } from '../mocks'

function renderSettingsMenu(enabled = false) {
  return render(
    <OptionsContext.Provider value={mockOptionsContextValue as any}>
      <ConnectContext.Provider value={{ ...mockConnectContextValue, enabled }}>
        <SettingsMenu />
      </ConnectContext.Provider>
    </OptionsContext.Provider>,
  )
}

describe('Settings menu', () => {
  it('orders settings by product priority instead of alphabetically', () => {
    renderSettingsMenu()

    const orderedOptions = [
      'Display',
      'Notifications',
      'Notes',
      'About',
      'Support',
      'Advanced',
      'Backup',
      'Lock',
      'Reset wallet',
    ].map((label) => screen.getByText(label))

    for (let index = 0; index < orderedOptions.length - 1; index++) {
      expect(
        orderedOptions[index].compareDocumentPosition(orderedOptions[index + 1]) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
    }
  })

  it('lists connected apps after the contacts, but only if the build has them', () => {
    const labels = () => screen.getAllByRole('button').map(({ textContent }) => textContent)
    const view = renderSettingsMenu()
    expect(labels()).toContain('Contacts')
    expect(labels()).not.toContain('Connected apps')
    view.unmount()

    renderSettingsMenu(true)
    expect(labels().indexOf('Connected apps')).toBe(labels().indexOf('Contacts') + 1)
  })
})
