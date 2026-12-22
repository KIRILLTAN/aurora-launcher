import { Component, type ReactNode } from 'react'
import { AlertTriangle } from 'lucide-react'

/** Ошибка на одной странице не должна оставлять пустое окно: показываем её и даём вернуться. */
export class ErrorBoundary extends Component<{ children: ReactNode; onHome: () => void }, { error?: Error }> {
  state: { error?: Error } = {}

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error }
  }

  render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children
    return (
      <div className="empty">
        <AlertTriangle size={46} color="var(--danger)" />
        <h3>На этой странице произошла ошибка</h3>
        <div className="selectable small" style={{ maxWidth: 560 }}>{error.message}</div>
        <button className="btn primary" onClick={() => { this.setState({ error: undefined }); this.props.onHome() }}>На главную</button>
      </div>
    )
  }
}
