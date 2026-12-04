import type { H3Event } from 'h3'
import { prisma } from '../../utils/prisma'
import { isStaff, requireUser } from '../../utils/session'
import { toChatMessageDto } from '../../utils/serialize'
import { chatMessageSchema, parseOrThrow } from '../../utils/validation'
import { badRequest, notFound } from '../../utils/errors'
import { publishChatEvent } from '../../utils/chat'

/**
 * Write a line of live chat (design_spec.md §3.3).
 *
 * A learner writes into their own single thread, which is created on the first
 * message so an account that never asks a question leaves no empty row behind.
 * Staff must name the conversation they are answering. Publishing the row on
 * the bus is what turns it into a live update for whoever is watching.
 *
 * The learner's first line is answered by the assistant, so a thread never opens
 * on silence. Staff replies are never greeted.
 */

/** The assistant that greets a learner on their first line (design_spec.md §3.3). */
const ASSISTANT_NAME = 'LearnStream Assistant'
const assistantGreeting = (name: string) =>
  `Hi ${name}, thank you for reaching out to us. How can I assist you today?`

export default defineEventHandler(async (event: H3Event) => {
  const user = await requireUser(event)
  const { body, conversationId: requestedId } = parseOrThrow(chatMessageSchema, await readBody(event))

  const staff = isStaff(user)

  let targetId: string
  let studentId: string

  if (staff) {
    if (!requestedId) throw badRequest('Choose a conversation to reply to.', 'conversation_required')

    const conversation = await prisma.conversation.findUnique({
      where: { id: requestedId },
      select: { id: true, userId: true }
    })
    if (!conversation) throw notFound('That conversation could not be found.')

    targetId = conversation.id
    studentId = conversation.userId
  } else {
    const conversation = await prisma.conversation.upsert({
      where: { userId: user.id },
      update: {},
      create: { userId: user.id },
      select: { id: true, userId: true }
    })

    targetId = conversation.id
    studentId = conversation.userId
  }

  // A thread is only born with a learner's first message, so no prior line means
  // this one is the opening — and staff replies are never counted.
  const isFirstLine =
    !staff && (await prisma.chatMessage.count({ where: { conversationId: targetId } })) === 0

  const now = new Date()

  // The message and the thread's ordering/read markers move together, so the
  // inbox can never sort by a line it has not stored yet.
  const [message] = await prisma.$transaction([
    prisma.chatMessage.create({
      data: {
        conversationId: targetId,
        authorId: user.id,
        authorName: user.name,
        fromStaff: staff,
        body
      }
    }),
    prisma.conversation.update({
      where: { id: targetId },
      data: {
        lastMessageAt: now,
        // Writing a line is proof of having read everything before it.
        ...(staff ? { staffReadAt: now } : { studentReadAt: now })
      }
    })
  ])

  const created = toChatMessageDto(message)
  publishChatEvent({ type: 'message', conversationId: targetId, studentId, message: created })

  if (isFirstLine) {
    const greeting = await prisma.chatMessage.create({
      data: {
        conversationId: targetId,
        // No account wrote this line; the flag is what marks it as the assistant's.
        authorId: null,
        authorName: ASSISTANT_NAME,
        fromStaff: false,
        fromBot: true,
        body: assistantGreeting(user.name)
      }
    })

    publishChatEvent({
      type: 'message',
      conversationId: targetId,
      studentId,
      message: toChatMessageDto(greeting)
    })
  }

  return { message: created }
})
