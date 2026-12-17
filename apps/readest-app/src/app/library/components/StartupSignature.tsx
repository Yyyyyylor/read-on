import { useEffect, useState } from 'react';
import styles from './StartupSignature.module.css';

let shown = false;

export default function StartupSignature() {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (
      shown ||
      document.hidden ||
      window.location.search ||
      !['/', '/library', '/library/'].includes(location.pathname)
    )
      return;
    shown = true;
    setVisible(true);
    const timer = window.setTimeout(() => setVisible(false), 300);
    const end = () => setVisible(false);
    document.addEventListener('visibilitychange', end);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', end);
      setVisible(false);
    };
  }, []);
  if (!visible) return null;
  return (
    <div aria-hidden='true' className={styles['signature']}>
      <svg width='42' height='30' viewBox='0 0 42 30' fill='none'>
        <path stroke='currentColor' d='M21 25Q13 21 2 23V5Q13 3 21 7Q29 3 40 5V23Q29 21 21 25V7' />
        <path className={styles['page']} d='M39 6L30 7L39 15Z' fill='currentColor' />
        <path className={styles['mark']} d='M19 1H23V20L21 18L19 20Z' fill='#b46542' />
      </svg>
      <span>Where We Left Off</span>
    </div>
  );
}
