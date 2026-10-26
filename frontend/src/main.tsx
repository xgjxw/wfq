import { StrictMode, Component, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';

class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: Error, info: ErrorInfo) { console.error('工作台渲染失败', error, info.componentStack); }
  render() {
    return this.state.failed ? <div className="fatal-error"><h1>页面暂时遇到问题</h1><p>本地记录未被删除。请刷新页面重试；不要清除浏览器数据。</p><button className="button primary" onClick={() => window.location.reload()}>重新加载</button></div> : this.props.children;
  }
}
createRoot(document.getElementById('root')!).render(<StrictMode><ErrorBoundary><App/></ErrorBoundary></StrictMode>);
