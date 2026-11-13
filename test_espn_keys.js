async function test() {
    const sumUrl = "https://site.api.espn.com/apis/site/v2/sports/soccer/esp.1/summary?event=401882814";
    const res = await fetch(sumUrl);
    const data = await res.json();
    console.log("Keys in summary:", Object.keys(data));
    console.log("Header status:", data.header?.competitions?.[0]?.status);
    console.log("Key events count:", data.keyEvents?.length);
    if (data.keyEvents?.[0]) console.log("Sample key event:", data.keyEvents[0]);
}
test();
