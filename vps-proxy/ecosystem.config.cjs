module.exports = {
  apps: [
    {
      name: 'netipflix-proxy',
      script: 'server.js',
      cwd: '/opt/netipflix-proxy',
      env: {
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: '3002',
        PUBLIC_BASE_URL: 'https://stream.startapp.net.br',
      },
      max_memory_restart: '512M',
      restart_delay: 2000,
    },
  ],
};
