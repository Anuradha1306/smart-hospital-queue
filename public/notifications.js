function isFiveMinuteWarning(token) {
  if (!token || token.status !== 'Waiting' || !token.available || !Array.isArray(token.estimate)) return false;
  const [low, high] = token.estimate;
  return Math.round((low + high) / 2) <= 5;
}

export function queueNotification(previous, current) {
  if (current.status === 'Called' && previous?.status !== 'Called') {
    return {title: 'Your token has been called', body: 'Please report to reception.'};
  }
  if (current.status === 'Missed' && previous?.status !== 'Missed') {
    return {title: 'Your call was missed', body: 'Please ask reception to requeue your token.'};
  }
  if (current.status === 'Cancelled' && previous?.status && previous.status !== 'Cancelled') {
    return {title: 'Your token was cancelled', body: 'Book a new token if you still need a consultation.'};
  }
  if (current.status !== 'Waiting') return null;
  if (!current.available && previous?.available !== false) {
    if (current.doctorStatus === 'On break' || current.doctorStatus === 'Unavailable') {
      return {
        title: 'Doctor unavailable · queue paused',
        body: 'Your doctor is currently ' + current.doctorStatus.toLowerCase() + '. Keep this page open for updates.',
      };
    }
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
  const fiveMin = isFiveMinuteWarning(current);
  const wasFiveMin = isFiveMinuteWarning(previous);
  if (fiveMin && !wasFiveMin && previous) {
    return {title: '5-minute warning', body: 'Your estimated waiting time is about 5 minutes or less.'};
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
