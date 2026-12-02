'use strict';

require('./src/db/env').loadEnv();

const { createServer } = require('./src/server');
const port = Number(process.env.PORT) || 3000;

createServer().listen(port);
