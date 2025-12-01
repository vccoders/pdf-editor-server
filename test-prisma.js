const { PrismaClient } = require('@prisma/client');

async function main() {
    const prisma = new PrismaClient();
    try {
        await prisma.$connect();
        console.log('Successfully connected to database');
        await prisma.$disconnect();
    } catch (e) {
        console.error('Error connecting:', e);
    }
}

main();
