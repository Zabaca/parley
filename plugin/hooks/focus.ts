// A surface module: it draws nothing, and tells the mod when the terminal's window gains or loses the focus, which
// only the surface knows. A terminal that does not report focus leaves it reading focused, and nothing is notified.
import type { ClientModule } from 'claude-code'

const focus: ClientModule<null, boolean> = (_props, surface) => {
  const focused = surface.isWindowFocused
  if (surface.state !== focused) {
    surface.setState(focused)
    surface.post({ focused })
  }
  return surface.elements.Text({ children: [''] })
}

export default focus
