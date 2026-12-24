// Runs target_scraper without Docker: `pm2 start ecosystem.config.cjs` (README, "Run without Docker").
// Both processes read .env in this folder. The topics process is separate on purpose, as its container is in
// docker-compose.yml: if it crashes or runs out of memory, the scraper API and the runs carry on.
const common = {
  cwd: __dirname,
  node_args: '--env-file=.env',
  instances: 1,
  exec_mode: 'fork',
  time: true,
};

module.exports = {
  apps: [
    {
      ...common,
      name: 'target-scraper',
      script: 'dist/index.js',
      // Loopback only, as docker-compose.yml publishes it. Put TLS in front before changing this.
      env: { HOST: process.env.HOST || '127.0.0.1' },
      // A run in progress is ended cleanly on a restart; pm2's default of 1.6 seconds would leave it "running".
      kill_timeout: 40000,
    },
    {
      ...common,
      name: 'target-scraper-topics',
      script: 'dist/topics/main.js',
      args: 'daemon',
      max_memory_restart: '1536M',
      kill_timeout: 30000,
    },
  ],
};
