// RecurringTopUp — renders nothing. On load, and whenever the app comes back
// to the foreground, extends recurring series to 90 days ahead and refreshes
// the views if anything was added. Must sit inside RefreshProvider.
import { useEffect, useRef } from 'react';
import { extendRecurringHorizon } from '@/lib/recurrence';
import { todayStr } from '@/lib/dates';
import { useRefresh } from './RefreshContext';

export default function RecurringTopUp() {
  const { refresh } = useRefresh();
  const running = useRef(false);

  useEffect(() => {
    const run = async () => {
      if (running.current || document.visibilityState !== 'visible') return;
      running.current = true;
      try {
        const { inserted } = await extendRecurringHorizon({ today: todayStr() });
        if (inserted > 0) refresh();
      } catch (e) {
        console.error('Recurring task top-up failed', e);
      } finally {
        running.current = false;
      }
    };
    run();
    document.addEventListener('visibilitychange', run);
    return () => document.removeEventListener('visibilitychange', run);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return null;
}
