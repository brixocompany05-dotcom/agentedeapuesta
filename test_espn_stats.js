async function test() {
    const scoreUrl = 'https://site.api.espn.com/apis/site/v2/sports/soccer/esp.1/scoreboard';
    const res = await fetch(scoreUrl);
    const data = await res.json();
    const event = data.events?.[0];
    if (!event) return console.log('No events');
    console.log('Event:', event.name, 'ID:', event.id);

    const sumUrl = `https://site.api.espn.com/apis/site/v2/sports/soccer/esp.1/summary?event=${event.id}`;
    const sumRes = await fetch(sumUrl);
    const sumData = await sumRes.json();
    
    console.log('Boxscore teams:', sumData.boxscore?.teams?.map(t => ({
        team: t.team.displayName,
        stats: t.statistics?.map(s => `${s.name}: ${s.displayValue}`)
    })));
}
test();
