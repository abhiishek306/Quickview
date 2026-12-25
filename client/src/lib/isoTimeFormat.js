const isoTimeFormat = (dateTime) => {
    const date = new Date(dateTime);
    const localTime=date.toLocaleTimeString('en-US',{
        hour: '2-digit', minute: '2-digit',
        hour12: true,
        timeZone: 'UTC',
        timeZoneName: 'short',
    });
    return localTime;
}
export default isoTimeFormat;