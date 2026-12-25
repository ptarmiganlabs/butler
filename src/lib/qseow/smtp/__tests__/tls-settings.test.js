import net from 'node:net';
import tls from 'node:tls';
import { jest } from '@jest/globals';

// Nodemailer isn't mocked here. It ignores options it doesn't know, so only a real connection shows
// whether Butler's TLS settings do anything.
describe('TLS settings for email, against a local mail server', () => {
    let sendEmailBasic;
    let getSmtpOptions;
    let mockLogger;
    let smtpConfig;
    let commands;
    let serverNames;
    const servers = [];

    /**
     * Starts a server on a free port on this computer.
     * @param {net.Server} server - The server to start.
     * @returns {Promise<number>} The port it listens on.
     */
    async function listen(server) {
        servers.push(server);
        await new Promise((resolve) => {
            server.listen(0, '127.0.0.1', resolve);
        });
        return server.address().port;
    }

    /**
     * Starts a mail server that stores the commands it gets, and accepts all but STARTTLS.
     * @param {object} options - Server options.
     * @param {boolean} options.offersStartTls - Whether the server says that it can switch to TLS.
     * @returns {Promise<number>} The port it listens on.
     */
    function startMailServer({ offersStartTls }) {
        const server = net.createServer((socket) => {
            let inMessage = false;
            let received = '';

            const answer = (line) => {
                if (inMessage) {
                    if (line === '.') {
                        inMessage = false;
                        socket.write('250 Queued\r\n');
                    }
                    return;
                }
                commands.push(line.split(' ')[0]);
                if (line.startsWith('EHLO')) {
                    socket.write(`250-mail.test\r\n${offersStartTls ? '250-STARTTLS\r\n' : ''}250 AUTH PLAIN\r\n`);
                } else if (line.startsWith('AUTH')) {
                    socket.write('235 Accepted\r\n');
                } else if (line.startsWith('STARTTLS')) {
                    socket.write('502 Not implemented\r\n');
                } else if (line.startsWith('DATA')) {
                    inMessage = true;
                    socket.write('354 Go ahead\r\n');
                } else if (line.startsWith('QUIT')) {
                    socket.end('221 Bye\r\n');
                } else {
                    socket.write('250 OK\r\n');
                }
            };

            socket.on('error', () => {});
            socket.on('data', (data) => {
                received += data;
                const lines = received.split('\r\n');
                received = lines.pop();
                lines.forEach(answer);
            });
            socket.write('220 mail.test ESMTP\r\n');
        });
        return listen(server);
    }

    /**
     * Starts a TLS server that stores the server name each client asks for, and then refuses the client.
     * @returns {Promise<number>} The port it listens on.
     */
    function startTlsServer() {
        const server = tls.createServer({
            SNICallback: (serverName, callback) => {
                serverNames.push(serverName);
                callback(new Error('No certificate'));
            },
        });
        server.on('tlsClientError', () => {});
        return listen(server);
    }

    /**
     * Sends an email with Butler's own function.
     * @returns {Promise<void>}
     */
    const send = () => sendEmailBasic('butler@example.com', ['admin@example.com'], 'normal', 'Subject', 'Body');

    beforeAll(async () => {
        mockLogger = { error: jest.fn(), warn: jest.fn(), debug: jest.fn() };

        const getSetting = (key) => {
            if (key === 'Butler.emailNotification.enable') return true;
            return key
                .replace('Butler.emailNotification.smtp.', '')
                .split('.')
                .reduce((settings, name) => settings?.[name], smtpConfig);
        };

        await jest.unstable_mockModule('../../../../globals.js', () => ({
            default: {
                config: { has: () => false, get: getSetting },
                logger: mockLogger,
                getErrorMessage: (err) => err.message,
            },
        }));

        ({ sendEmailBasic } = await import('../../../smtp_core.js'));
        ({ getSmtpOptions } = await import('../config.js'));
    });

    beforeEach(() => {
        jest.clearAllMocks();
        commands = [];
        serverNames = [];
        smtpConfig = {
            host: '127.0.0.1',
            port: 0,
            secure: false,
            tls: { serverName: null, ignoreTLS: false, requireTLS: false, rejectUnauthorized: true },
            auth: { enable: true, user: 'user', password: 'password' },
        };
    });

    afterEach(async () => {
        await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
    });

    test('requireTLS: true sends neither login nor email if the server has no TLS', async () => {
        smtpConfig.port = await startMailServer({ offersStartTls: false });
        smtpConfig.tls.requireTLS = true;

        await send();

        expect(commands).toContain('STARTTLS');
        expect(commands).not.toContain('AUTH');
        expect(commands).not.toContain('MAIL');
        expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('STARTTLS'));
    });

    test('requireTLS: false sends the email if the server has no TLS', async () => {
        smtpConfig.port = await startMailServer({ offersStartTls: false });

        await send();

        expect(commands).toContain('DATA');
        expect(commands).not.toContain('STARTTLS');
        expect(mockLogger.error).not.toHaveBeenCalled();
    });

    test('ignoreTLS: true does not switch to TLS when the server offers it', async () => {
        smtpConfig.port = await startMailServer({ offersStartTls: true });
        smtpConfig.tls.ignoreTLS = true;

        await send();

        expect(commands).toContain('DATA');
        expect(commands).not.toContain('STARTTLS');
    });

    test('ignoreTLS: false switches to TLS when the server offers it', async () => {
        smtpConfig.port = await startMailServer({ offersStartTls: true });

        await send();

        expect(commands).toContain('STARTTLS');
        expect(commands).not.toContain('AUTH');
    });

    test('requireTLS wins over ignoreTLS', async () => {
        smtpConfig.port = await startMailServer({ offersStartTls: false });
        smtpConfig.tls.requireTLS = true;
        smtpConfig.tls.ignoreTLS = true;

        await send();

        expect(commands).not.toContain('AUTH');
        expect(commands).not.toContain('MAIL');
    });

    test('serverName is the name used for TLS', async () => {
        smtpConfig.port = await startTlsServer();
        smtpConfig.secure = true;
        smtpConfig.tls.serverName = 'mail.example.com';

        await send();

        expect(serverNames).toEqual(['mail.example.com']);
    });

    test.each([null, ''])('serverName %j is left out, so that nodemailer uses the host', (serverName) => {
        smtpConfig.tls.serverName = serverName;

        expect(getSmtpOptions().tls).not.toHaveProperty('servername');
    });
});
