async function test() {
    const sumUrl = "https://site.api.espn.com/apis/site/v2/sports/soccer/esp.1/summary?event=401882814";
    const res = await fetch(sumUrl);
    const data = await res.json();
    console.log("Odds:", JSON.stringify(data.odds?.[0] || data.pickcenter?.[0], null, 2));
}
test();
