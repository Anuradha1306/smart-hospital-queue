export function queueNotification(previous, current) {
  if (current.status === 'Called' && previous?.status !== 'Called') {
    return {title: 'Your token has been called', body: 'Please report to reception.'};
  }
  if (current.status === 'Missed' && previous?.status !== 'Missed') {
    return {title: 'Your call was missed', body: 'Please ask reception to requeue your token.'};
  }
  if (current.status !== 'Waiting') return null;
  if (!current.available && previous?.available !== false) {
    return {title: 'Your queue is paused', body: 'Keep this page open for updates.'};
  }
  if (current.available && previous?.available === false) {
    return {title: 'Your queue has resumed', body: 'Check your current place on the tracking page.'};
  }
  const near = current.available && current.ahead <= 1;
  const wasNear = previous?.status === 'Waiting' && previous.available && previous.ahead <= 1;
  if (near && !wasNear) {
    return {title: 'Your turn is approaching', body: current.ahead === 0
      ? 'You are next in the waiting queue.' : 'One token is ahead of yours in the waiting queue.'};
  }
  return null;
}

export function desktopAlert(alert, tokenCode) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const notification = new Notification(alert.title, {body: alert.body, tag: 'carequeue-' + tokenCode});
    notification.onclick = () => {
      window.focus();
      notification.close();
    };
  } catch {
    // Some browsers only allow notifications from a service worker.
  }
}
