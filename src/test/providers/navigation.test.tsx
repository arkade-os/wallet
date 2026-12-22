import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useContext, useEffect } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { NavigationContext, NavigationProvider, overlayHandler, Pages } from '../../providers/navigation'

function DuplicateWalletNavigateProbe() {
  const { isInitialLoad, navigate, screen: currentScreen } = useContext(NavigationContext)

  useEffect(() => {
    navigate(Pages.Wallet)
    navigate(Pages.Wallet)
  }, [navigate])

  return <div data-testid='navigation-probe' data-screen={currentScreen} data-initial-load={String(isInitialLoad)} />
}

function PageProbe() {
  const { navigate, screen: page } = useContext(NavigationContext)
  return (
    <button type='button' onClick={() => navigate(page === Pages.Activity ? Pages.Wallet : Pages.Activity)}>
      {Pages[page]}
    </button>
  )
}

describe('NavigationProvider', () => {
  it('preserves the wallet initial-load flag when duplicate wallet navigations happen before render', async () => {
    render(
      <NavigationProvider>
        <DuplicateWalletNavigateProbe />
      </NavigationProvider>,
    )

    const probe = screen.getByTestId('navigation-probe')

    await waitFor(() => expect(probe).toHaveAttribute('data-screen', String(Pages.Wallet)))

    expect(probe).toHaveAttribute('data-initial-load', 'true')
  })
})

describe('overlayHandler', () => {
  const page = () => screen.getByRole('button')
  const showActivity = () => {
    render(
      <NavigationProvider>
        <PageProbe />
      </NavigationProvider>,
    )
    fireEvent.click(page())
    expect(page()).toHaveTextContent('Activity')
  }
  const backLeavesThePage = async () => {
    history.back()
    await waitFor(() => expect(page()).toHaveTextContent('Init'))
  }

  it('gets Back instead of the page, once', async () => {
    const onBack = vi.fn()
    showActivity()
    overlayHandler.open(onBack)

    history.back()
    await waitFor(() => expect(onBack).toHaveBeenCalledTimes(1))
    expect(page()).toHaveTextContent('Activity')

    await backLeavesThePage()
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it('leaves no trace in the history when it closes by itself', async () => {
    const onBack = vi.fn()
    showActivity()
    overlayHandler.open(onBack)
    overlayHandler.close()

    await waitFor(() => expect(overlayHandler.leaving).toBe(false))
    expect(page()).toHaveTextContent('Activity')
    await backLeavesThePage()
    expect(onBack).not.toHaveBeenCalled()
  })

  it('can open again before the browser went back', async () => {
    const onBack = vi.fn()
    showActivity()
    overlayHandler.open(() => {})
    overlayHandler.close()
    overlayHandler.open(onBack)
    await waitFor(() => expect(overlayHandler.leaving).toBe(false))

    history.back()
    await waitFor(() => expect(onBack).toHaveBeenCalledTimes(1))
    expect(page()).toHaveTextContent('Activity')
    await backLeavesThePage()
  })

  it('stays in charge of Back when the page below goes home', async () => {
    const onBack = vi.fn()
    showActivity()
    overlayHandler.open(onBack)
    fireEvent.click(page())
    expect(page()).toHaveTextContent('Wallet')
    await new Promise((resolve) => window.addEventListener('popstate', resolve, { once: true }))
    expect(onBack).not.toHaveBeenCalled()

    history.back()
    await waitFor(() => expect(onBack).toHaveBeenCalledTimes(1))
    expect(page()).toHaveTextContent('Wallet')
  })
})
